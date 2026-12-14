/**
 * confirmationResolve — the write-confirmation resolution flow
 * (Phase-12 extraction from chatEngine.resolveConfirmation).
 *
 * Owns the whole approved/rejected lifecycle behind callback deps:
 * prune-before-await idempotency, JEV posting-guard advisory/block,
 * execution, success bookkeeping (ledger idempotency keys, read-cache
 * invalidation counter), batch-outcome enrichment, failure guidance,
 * and the loop resume. Engine coupling arrives via deps
 * (epoch/store/history-adjacent callbacks); tool execution and the JEV
 * posting check are imported directly (mockable).
 *
 * One deliberate, behavior-equivalent collapse vs. the original: the
 * pending call is found AND pruned in a single synchronous step
 * (`takePending`). The original pruned at two synchronous points
 * (missing-message path and main path) with no await in between, so
 * pruning at entry is observationally identical — and it keeps the
 * prune strictly before the first await, which is the idempotency
 * invariant that prevents double execution.
 */
import { checkJevPostingTool, isPostingGuardBlocked, postingBadge } from '../jev/jevPostingGuard';
import { executeToolCall, resolveTool } from './toolExecutor';
import { summarizeResult } from './resultCards';
import { withBadge } from './confirmations';
import { buildIdempotencyKey, summarizeBatchOutcomeForModel } from './batchQueue';
import { untrustedDataBlock } from './llmParts';
import { renderErrorGuidance } from './errorTaxonomy';
import type { PendingToolCall, ToolContext } from '../types';
import type { JobBatchDetail } from '../api/batchTypes';

export interface ConfirmationResolveDeps {
  companyId: string;
  ctx: ToolContext;
  /** Recovery generation captured at call time (epoch guards). */
  epoch: number;
  currentEpoch: () => number;
  touchProgress: () => void;
  setProcessing: (v: boolean) => void;
  addMessage: (msg: { role: 'assistant'; kind: 'error'; content: string }) => void;
  /** Find + prune the pending call synchronously (before any await). */
  takePending: (callId: string) => PendingToolCall | undefined;
  findMessageIdByCallId: (callId: string) => string | undefined;
  toolCallStatus: (messageId: string) => string | undefined;
  toolCallArgsSummary: (messageId: string) => string | undefined;
  updateToolCall: (messageId: string, patch: Partial<PendingToolCall>) => void;
  pushToolResultAfterPartner: (callId: string, content: string) => void;
  resumeLoopIfDrained: () => Promise<void>;
  startBatchRun: (batchId: string, messageId: string) => Promise<JobBatchDetail | null>;
  /** Identical-retry guard bookkeeping (engine-owned key + counter). */
  registerFailedAttempt: (toolName: string, args: unknown) => void;
  /** Anti-fabrication credit: a write really landed this send. */
  markWriteSucceeded: (toolName: string) => void;
  /** Session duplicate guard: register a completed idempotency key. */
  registerCompletedKey: (key: string) => void;
  /** Invalidate the read-result cache after a landed write. */
  bumpWriteCounter: () => void;
}

export async function resolveConfirmationFlow(
  deps: ConfirmationResolveDeps,
  callId: string,
  approved: boolean,
): Promise<void> {
  // Idempotency: prune the pending call BEFORE any await. The UI hides the
  // buttons on the synchronous status flip, but main-thread saturation can
  // process a second queued activation before React flushes — executing the
  // same financial write twice is the failure this prevents.
  const pending = deps.takePending(callId);
  if (!pending) return;
  const messageId = deps.findMessageIdByCallId(callId);
  if (!messageId) return;
  if (deps.toolCallStatus(messageId) === 'executing') return;

  deps.setProcessing(true);
  deps.touchProgress();
  const myEpoch = deps.epoch;

  try {
    if (approved) {
      const postingCheck = await checkJevPostingTool(
        deps.companyId,
        pending.toolName,
        resolveTool(pending.toolName),
        pending.args,
      );
      if (isPostingGuardBlocked(postingCheck.result)) {
        const reason = `تم منع التنفيذ بواسطة JEV: ${postingCheck.result.reason}`;
        const badge = postingBadge(postingCheck.result);
        if (myEpoch !== deps.currentEpoch()) return;
        const currentSummary = deps.toolCallArgsSummary(messageId) ?? pending.argsSummary;
        deps.updateToolCall(messageId, {
          status: 'error',
          argsSummary: withBadge(currentSummary, badge || reason),
          resultSummary: reason,
        });
        deps.registerFailedAttempt(pending.toolName, pending.args);
        deps.pushToolResultAfterPartner(callId, `خطأ: ${reason}`);
        await deps.resumeLoopIfDrained();
        return;
      }
      if (myEpoch !== deps.currentEpoch()) return;
      const badge = postingBadge(postingCheck.result);
      if (badge) {
        const currentSummary = deps.toolCallArgsSummary(messageId) ?? pending.argsSummary;
        const merged = withBadge(currentSummary, badge);
        if (merged !== (currentSummary ?? '')) {
          deps.updateToolCall(messageId, { argsSummary: merged });
        }
      }
    }

    deps.updateToolCall(messageId, { status: 'executing' });

    if (approved) {
      const outcome = await executeToolCall(pending.toolName, pending.args, deps.ctx);
      if (myEpoch !== deps.currentEpoch()) return;

      if (outcome.ok) {
        deps.updateToolCall(messageId, {
          status: 'success',
          resultSummary: summarizeResult(outcome.result),
        });

        // Mark as REALLY executed — the anti-fabrication guard allows
        // success claims only when at least one write landed here.
        deps.markWriteSucceeded(pending.toolName);
        // Session duplicate guard: a later IDENTICAL singleton (or batch
        // item) must be refused, not re-executed.
        try {
          deps.registerCompletedKey(buildIdempotencyKey(pending.toolName, pending.args));
        } catch { /* ledger is best-effort */ }
        // READ-LOOP GUARD: a successful write changed the data — repeated
        // reads after this point are legitimate (fresh balance, fresh
        // list) and must execute again instead of hitting the cache.
        deps.bumpWriteCounter();

        // Batch tools hand back a batchId to run: the single approval the
        // user just gave covers the whole batch. The batch runs INSIDE the
        // confirmation and the model receives the FINAL state (progress +
        // named failures) as the tool result. No second approval round.
        const batchId = (outcome.result as { startBatchRun?: unknown } | null)?.startBatchRun;
        if (typeof batchId === 'string' && batchId) {
          const detail = await deps.startBatchRun(batchId, messageId);
          const enriched = {
            ...(outcome.result as Record<string, unknown>),
            batchOutcome: summarizeBatchOutcomeForModel(detail),
          };
          deps.pushToolResultAfterPartner(callId, untrustedDataBlock('نتيجة أداة', JSON.stringify(enriched)));
        } else {
          deps.pushToolResultAfterPartner(callId, untrustedDataBlock('نتيجة أداة', JSON.stringify(outcome.result)));
        }
      } else {
        deps.updateToolCall(messageId, {
          status: 'error',
          resultSummary: outcome.error ?? 'خطأ غير معروف',
        });

        // Identical-retry guard bookkeeping: remember this exact call failed
        // so runLoop stops re-issuing confirmation cards for it forever.
        deps.registerFailedAttempt(pending.toolName, pending.args);

        // The failure reaches the model WITH the structured guidance block
        // (classification + reason + fixHint) so the next reply guides the
        // user to the resolution instead of repeating the raw error.
        const guidance = outcome.errorClass ? `\n${renderErrorGuidance(outcome.errorClass)}` : '';
        deps.pushToolResultAfterPartner(callId, `خطأ: ${outcome.error}${guidance}`);
      }
    } else {
      // Rejected
      deps.updateToolCall(messageId, {
        status: 'rejected',
        resultSummary: 'تم رفض العملية من المستخدم',
      });
      deps.pushToolResultAfterPartner(callId, 'تم رفض العملية من المستخدم. لا تحاول التنفيذ مرة أخرى.');
    }

    // OpenAI-compatible providers require one tool response per emitted call.
    // Resume only after every pending write call has been resolved.
    await deps.resumeLoopIfDrained();
  } catch (e) {
    if (myEpoch !== deps.currentEpoch()) return;
    const errorText = e instanceof Error ? e.message : String(e);
    deps.addMessage({ role: 'assistant', kind: 'error', content: errorText });
  } finally {
    // Epoch guard (same rationale as send's finally).
    if (myEpoch === deps.currentEpoch()) deps.setProcessing(false);
  }
}

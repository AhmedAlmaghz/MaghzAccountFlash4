/**
 * batchResume — resume a persisted batch (Phase-11 extraction from
 * chatEngine.resumeBatchById).
 *
 * The original approval still covers the run: no new confirmation round.
 * Owns a plain text message that doubles as the progress line (via the
 * caller's startBatchRun). Decision order is unchanged:
 *   busy/duplicate-worker → not found → done → cancelled →
 *   nothing pending (terminal partial/running, deduped message) →
 *   permanent-failure refusal → retry failed / unpause → run.
 * Engine coupling arrives via BatchResumeDeps (epoch/store/history
 * callbacks); the batch APIs are imported directly (mockable).
 */
import { getBatch } from '../api/batch';
import { aiApi } from '../api';
import { batchItemLabel, planBatchResume } from './batchQueue';
import { isPostingToolName, isPostingTool } from './postGate';
import { getTool } from '../tools/registry';
import { batchProgressLine, isBatchActive } from './batchRunner';

export interface BatchResumeDeps {
  companyId: string;
  userId: string;
  /** Recovery generation captured at call time (finally guard). */
  epoch: number;
  currentEpoch: () => number;
  isProcessing: () => boolean;
  setProcessing: (v: boolean) => void;
  touchProgress: () => void;
  addMessage: (msg: { role: 'assistant'; kind: 'text' | 'error'; content: string }) => string;
  pushHistoryAssistant: (content: string) => void;
  /** Last UI store message content ('' when none) — dedupe guard input. */
  lastStoreContent: () => string;
  clearAbort: () => void;
  startBatchRun: (batchId: string, messageId: string) => Promise<unknown>;
}

export async function resumeBatch(
  deps: BatchResumeDeps,
  batchId: string,
): Promise<{ started: boolean; message: string }> {
  if (deps.isProcessing() || isBatchActive(batchId)) {
    // Already driven here — no second loop (P1 double-worker guard).
    return { started: false, message: 'المعالج مشغول الآن — انتظر انتهاء العملية الحالية ثم أعد المحاولة' };
  }
  deps.setProcessing(true);
  deps.touchProgress();
  try {
    const got = await getBatch(batchId, { companyId: deps.companyId, userId: deps.userId });
    if (!got.success || !got.data) {
      const msg = got.error || 'الدفعة غير موجودة';
      deps.addMessage({ role: 'assistant', kind: 'error', content: msg });
      deps.pushHistoryAssistant(msg);
      return { started: false, message: msg };
    }
    const detail = got.data;
    if (detail.status === 'done') {
      const msg = 'الدفعة مكتملة أصلاً — لا شيء لاستئنافه';
      deps.addMessage({ role: 'assistant', kind: 'text', content: msg });
      deps.pushHistoryAssistant(msg);
      return { started: false, message: msg };
    }
    if (detail.status === 'cancelled') {
      const msg = 'الدفعة ملغاة — أنشئ دفعة جديدة بدلاً من ذلك';
      deps.addMessage({ role: 'assistant', kind: 'error', content: msg });
      deps.pushHistoryAssistant(msg);
      return { started: false, message: msg };
    }
    // Phase-23: a draft was staged but never approved — resuming it as a
    // run would spin the worker against the claim gate. Point at the
    // append→commit protocol instead (the banner now surfaces drafts so
    // an interrupted plan is finishable, not forgotten).
    if (detail.status === 'draft') {
      const pending = (detail.items ?? []).filter((i) => i.status === 'queued').length;
      const msg = `الدفعة مسودة لم تُعتمد بعد — فيها ${detail.totalCount} عملية مُلحقة (${pending} بانتظار الاعتماد). أكمل إلحاق بقية العناصر بـ ai.append_batch ثم اعتمدها بـ ai.commit_batch، أو قل «صفّر الطابور» للتخلص منها.`;
      deps.addMessage({ role: 'assistant', kind: 'text', content: msg });
      deps.pushHistoryAssistant(msg);
      return { started: false, message: msg };
    }
    // Nothing left to resume — a partial/running batch with no
    // queued/running items is TERMINAL work; running it again just
    // re-emits the same summary (6 duplicate messages in session 2026-09-14).
    const pendingItems = (detail.items ?? []).filter(
      (i) => i.status === 'queued' || i.status === 'running',
    ).length;
    if (pendingItems === 0 && (detail.status === 'partial' || detail.status === 'running')) {
      const failedNamed = (detail.items ?? [])
        .filter((i) => i.status === 'failed')
        .slice(0, 6)
        .map((i) => batchItemLabel(i));
      const msg = `لا جديد للاستئناف — الدفعة اكتملت جزئياً سابقاً (${batchProgressLine(detail)})${failedNamed.length > 0 ? ` — الفاشل: ${failedNamed.join('؛ ')}` : ''}. قل "أعد الفاشلة" إن أردت التصحيح — ولا تستدعِ الاستئناف مجدداً لهذه الدفعة (تكراره يولّد نفس الرسالة).`;
      // Repeated "استمر" on a finished batch spawned identical messages
      // polluting context — never push the same message twice in a row.
      if (deps.lastStoreContent() === msg) return { started: false, message: msg };
      deps.addMessage({ role: 'assistant', kind: 'error', content: msg });
      deps.pushHistoryAssistant(msg);
      return { started: false, message: msg };
    }
    // Phase-24 post gate: a legacy batch (post_requested NULL → false)
    // carrying posting items must NEVER be run as-is — its posting items
    // refuse at run time, but a resume that silently requeues everything
    // hides that. Name it honestly and stop (draft items stay resumable
    // by creating a fresh draft batch without the posting items).
    if (detail.postRequested !== true) {
      const postingItems = (detail.items ?? []).filter((i) => {
        const itemTool = getTool(i.toolName);
        return isPostingTool(itemTool) || isPostingToolName(i.toolName);
      });
      if (postingItems.length > 0) {
        const msg = `لا يمكن استئناف هذه الدفعة كما هي: تحتوي ${postingItems.length} عنصر ترحيل ولم يطلب الأمر الأصلي الترحيل صراحة (قاعدة «لا ترحيل بلا طلب صريح»). أنشئ دفعة مسودات جديدة بعناصر الإنشاء فقط، أو اطلب الترحيل صراحة في أمر جديد.`;
        deps.addMessage({ role: 'assistant', kind: 'error', content: msg });
        deps.pushHistoryAssistant(msg);
        return { started: false, message: msg };
      }
    }
    // Phase-23: an approved-but-never-claimed batch (status 'pending') was
    // previously invisible to resumption and forgotten forever. Its
    // approval already happened (enqueue/commit returned success) — running
    // it needs no new confirmation, exactly like an unpause below.
    const isPendingStart = detail.status === 'pending';
    if (detail.failedCount > 0) {
      // Permanent failures re-fail IDENTICALLY on every resume — refuse
      // honestly with per-item fixes instead of burning a worker cycle.
      const failed = (detail.items ?? []).filter((i) => i.status === 'failed');
      const plan = planBatchResume(failed);
      if (plan.action === 'refuse-permanent') {
        deps.addMessage({ role: 'assistant', kind: 'error', content: plan.message });
        deps.pushHistoryAssistant(plan.message);
        return { started: false, message: plan.message };
      }
      const retry = await aiApi.batchRetryFailed(deps.companyId, deps.userId, batchId);
      if (!retry.success) {
        const msg = retry.error || 'فشل إعادة العناصر الفاشلة';
        deps.addMessage({ role: 'assistant', kind: 'error', content: msg });
        deps.pushHistoryAssistant(msg);
        return { started: false, message: msg };
      }
    } else if (detail.status === 'paused' || isPendingStart) {
      // 'pending' already counts as approved (claim flips it internally);
      // setStatus running from pending is rejected by the transition map,
      // so only paused batches get the explicit unpause call.
      const unpause = detail.status === 'paused'
        ? await aiApi.batchSetStatus(deps.companyId, deps.userId, batchId, 'running')
        : { success: true };
      if (!unpause.success) {
        const msg = unpause.error || 'فشل إلغاء الإيقاف';
        deps.addMessage({ role: 'assistant', kind: 'error', content: msg });
        deps.pushHistoryAssistant(msg);
        return { started: false, message: msg };
      }
    }
    const messageContent = `استئناف الدفعة: ${detail.title || batchId}`;
    const messageId = deps.addMessage({
      role: 'assistant',
      kind: 'text',
      content: messageContent,
    });
    deps.pushHistoryAssistant(messageContent);
    deps.clearAbort();
    await deps.startBatchRun(batchId, messageId);
    return { started: true, message: messageContent };
  } catch (e) {
    // Surface an honest error instead of swallowing rejections silently.
    const errorText = e instanceof Error ? e.message : String(e);
    const msg = `فشل استئناف الدفعة: ${errorText}`;
    deps.addMessage({ role: 'assistant', kind: 'error', content: msg });
    deps.pushHistoryAssistant(msg);
    return { started: false, message: msg };
  } finally {
    // Epoch guard: a late-finishing abandoned resume must not clear a
    // newer cycle's busy flag.
    if (deps.epoch === deps.currentEpoch()) deps.setProcessing(false);
  }
}

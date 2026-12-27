/**
 * loopOrchestration — the agent loop body (Phase-21 extraction from
 * chatEngine.runLoop + emitStoppedNotice/emitMaxIterationsNotice).
 *
 * Owns cycle orchestration behind deps: epoch orphan-guard, stop
 * check, pre-call token-budget gate (never cuts a turn mid-flight,
 * never fails silently), per-cycle routing + streaming hand-off,
 * the ONE-SHOT transient-provider retry (429/503/529 or a lost
 * stream get a single 15s backoff, refunding the iteration; anything
 * else fails fast), terminal dispatch to record/finalize/runToolCalls,
 * and the honest stopped / max-iterations notices (batch-aware: a
 * still-running background batch is reported as such, never as loss).
 *
 * All stage work lives in the already-extracted units; this module
 * is the conductor. Engine coupling arrives via deps (epoch,
 * iteration counter, usage/budget, abort flag, stage callbacks);
 * transient classification and the iteration cap are imported from
 * the existing `./runLoop` re-export surface (single source in
 * `../api/providerPolicy.js`).
 */
import { checkBudget, formatUsage, type TokenUsage } from './usageMeter';
import { traceSend } from './sendTrace';
import { isAnyBatchActive } from './batchRunner';
import { MAX_ITERATIONS, isTransientProviderError } from './runLoop';
import { getNotice } from './noticeStrings';
import type { StreamOutcome } from './streaming';
import type { ChatMessage, LlmCompletionData, LlmTool } from '../types';

/**
 * Backoff before the single transient-provider retry (429/503/529/
 * lost stream). Long enough for quota windows to ease and overload
 * to drain, short enough that the user does not stare at a frozen
 * chat. (Moved here from chatEngine with the extraction; the retry
 * was its only consumer.)
 */
const TRANSIENT_RETRY_DELAY_MS = 15_000;

/**
 * Hard ceiling on TOTAL loop cycles across all confirmation resumes of one
 * user send (Phase-23). Generous vs the 10/stretch cap (a send may
 * legitimately approve 2–3 batches), finite so no approve→resume cycle can
 * spin forever re-emitting the same partial.
 */
export const GLOBAL_MAX_ITERATIONS = 40;

export interface LoopOrchestrationDeps {
  /** Current recovery generation (fresh read at every check). */
  epoch: () => number;
  consumeAbort: () => boolean;
  iterationCount: () => number;
  incrementIteration: () => void;
  decrementIteration: () => void;
  /**
   * Phase-23 cross-confirmation budget: MAX_ITERATIONS resets after every
   * drained confirmation (resumeLoopIfDrained), so an
   * approve→resume→approve cycle was unbounded — the model could re-run
   * batches forever within one user send. The engine supplies a global
   * counter spanning the whole send; absent in unit tests (then only the
   * per-stretch cap applies, as before).
   */
  globalIterationCount?: () => number;
  incrementGlobalIteration?: () => void;
  sessionUsage: () => TokenUsage;
  sessionTokenBudget: () => number | null;
  touchProgress: () => void;
  routeCycleTools: () => Promise<LlmTool[]>;
  drainStreaming: (llmTools: LlmTool[]) => Promise<StreamOutcome>;
  recordAssistantTurn: (
    data: LlmCompletionData,
    streamingId: string | null,
    streamedContent: boolean,
  ) => void;
  finalizeText: (
    data: LlmCompletionData,
    streamingId: string | null,
    streamedContent: boolean,
  ) => Promise<void>;
  runToolCalls: (
    toolCalls: LlmCompletionData['toolCalls'],
    myEpoch: number,
  ) => Promise<boolean>;
  addMessage: (msg: Omit<ChatMessage, 'id' | 'createdAt'>) => string;
  sleep: (ms: number) => Promise<void>;
  /** Current user-facing reply language code (for localized harness notices). */
  getResponseLanguage?: () => string;
}

function emitStoppedNotice(deps: LoopOrchestrationDeps): void {
  deps.addMessage({
    role: 'assistant',
    kind: 'text',
    content: getNotice('stopped', deps.getResponseLanguage?.()),
  });
}

function emitMaxIterationsNotice(deps: LoopOrchestrationDeps): void {
  const key = isAnyBatchActive() ? 'maxIterationsBatch' : 'maxIterationsPlain';
  deps.addMessage({ role: 'assistant', kind: 'text', content: getNotice(key, deps.getResponseLanguage?.()) });
}

export async function runLoopStage(deps: LoopOrchestrationDeps): Promise<void> {
  // Orphaned work from before a watchdog recovery must die quietly —
  // its results belong to a session the UI already moved past.
  const myEpoch = deps.epoch();
  // One transient-failure retry per stretch (reset on success):
  // 429/503/529 or a lost stream get a single backoff retry, not an
  // error dead-end.
  let retriedOnce = false;
  while (
    deps.iterationCount() < MAX_ITERATIONS
    && (deps.globalIterationCount?.() ?? 0) < GLOBAL_MAX_ITERATIONS
  ) {
    if (myEpoch !== deps.epoch()) return;
    // User pressed stop between turns — end the loop gracefully.
    if (deps.consumeAbort()) {
      emitStoppedNotice(deps);
      return;
    }
    // Token budget: stop BEFORE the next provider call — never cut a
    // turn mid-flight, and never fail silently. The cap counts settled
    // round-trips only (recordAssistantTurn), so this check is exact.
    if (checkBudget(deps.sessionUsage().totalTokens, deps.sessionTokenBudget()) === 'exceeded') {
      deps.addMessage({
        role: 'assistant',
        kind: 'error',
        content: `${getNotice('budgetExceeded', deps.getResponseLanguage?.())} (${formatUsage(deps.sessionUsage())})`,
      });
      return;
    }

    deps.incrementIteration();
    deps.incrementGlobalIteration?.();
    deps.touchProgress();

    const llmTools = await deps.routeCycleTools();
    deps.touchProgress();
    const stream = await deps.drainStreaming(llmTools);
    deps.touchProgress();
    if (stream.outcome === 'stopped') return;
    const { response: firstResponse, streamingId, streamedContent } = stream;

    // A watchdog recovery happened while the provider call was in
    // flight — drop its results instead of writing them over the
    // recovered state.
    if (myEpoch !== deps.epoch()) return;

    // ── Transient-provider retry (once) ─────────────────────────────
    // 429 (quota) / 503 / 529 (provider overload) / a lost stream are
    // TEMPORARY: one backoff retry recovers most of them instead of
    // dumping a dead-end error on the user. Anything else (auth,
    // model, validation) fails fast — retrying it would only burn
    // quota.
    const response = firstResponse;
    if (!response.success || !response.data) {
      const errText = String(response.error ?? '');
      const transient = isTransientProviderError(errText);
      if (transient && !retriedOnce) {
        retriedOnce = true;
        traceSend('transient-retry');
        deps.addMessage({
          role: 'assistant',
          kind: 'text',
          content: getNotice('providerRetry', deps.getResponseLanguage?.()),
        });
        await deps.sleep(TRANSIENT_RETRY_DELAY_MS);
        if (myEpoch !== deps.epoch()) return;
        deps.decrementIteration(); // this turn did not consume an iteration
        continue;
      }
      deps.addMessage({
        role: 'assistant',
        kind: 'error',
        content: response.error ?? 'فشل الاتصال بمزود الذكاء الاصطناعي',
      });
      return;
    }
    // A successful response resets the one-shot retry budget for the
    // NEXT transient failure later in the same conversation.
    retriedOnce = false;

    const data = response.data;
    deps.recordAssistantTurn(data, streamingId, streamedContent);

    // If no tool calls → final text response
    if (data.toolCalls.length === 0) {
      await deps.finalizeText(data, streamingId, streamedContent);
      return;
    }

    // Tool calls → execute reads, card writes. False = stop the loop
    // (epoch aborted, all writes exhausted, or confirmation pending).
    if (!(await deps.runToolCalls(data.toolCalls, myEpoch))) return;

    // Reads only — the loop continues to the next cycle.
  }

  // Safety: max iterations reached — batch-aware honest notice.
  emitMaxIterationsNotice(deps);
}

/**
 * turnFinalize — assistant-turn recording + final-text branch
 * (Phase-18 extraction from chatEngine.recordAssistantTurn +
 * finalizeText + correctFabricatedReply).
 *
 * recordAssistantTurn meters EVERY provider round-trip (reported
 * usage or a local estimate when the provider omits it), persists the
 * durable usage row, fires the once-per-session 80% budget notice,
 * appends the sanitized assistant turn to history (preserving extra
 * tool-call props such as Gemini thought_signatures without letting
 * them override name/arguments), and drops a text-less streaming
 * placeholder.
 *
 * finalizeText runs the anti-fabrication guards (pure decision in
 * ./claims) BEFORE display — business-action claims without executed
 * writes, global-completion claims over failed ledger items, and
 * imitation tool-blocks are corrected via a bounded retry into
 * runLoop; then the best-effort JEV draft guard asks safety and
 * (Phase-2) semantic claim questions in one call, correcting only
 * paraphrased claims that still lack executed-write evidence;
 * then renders the sanitized text into the placeholder bubble or a
 * fresh one.
 *
 * Engine coupling arrives via deps (usage fields, ledger, history,
 * store, retry counter, loop) — the pure decisions and JEV check are
 * imported directly (mockable).
 */
import { evaluateFinalTextGuards, evaluateJevClaimScores, stripImitationToolBlocks, buildFabricationCorrectionMessage } from './claims';
import { jevGuardCheck } from '../jev/jevGuard';
import { estimateJevCost, recordJevMetric } from '../jev/jevMetrics';
import { deadlineOr } from './deadline';
import { estimatedRawUsage, formatUsage, type RawUsage, type TokenUsage } from './usageMeter';
import { persistUsageLog } from './usageLog';
import { getNotice } from './noticeStrings';
import type { TaskLedger } from './taskLedger';
import type { ChatMessage, LlmCompletionData, LlmMessage } from '../types';

export interface TurnFinalizeDeps {
  companyId: string;
  userId: string;
  /** Windowed (hole-cleaned, budget-sliced) history for metering estimates. */
  windowedHistory: () => LlmMessage[];
  /**
   * Fold reported usage into send+session totals (engine-owned
   * fields); returns the session usage AFTER the fold.
   */
  meterReportedUsage: (reported: RawUsage) => TokenUsage;
  /** Once-per-session 80% budget gate (check + latch engine-side). */
  shouldWarnBudget: (sessionTotalTokens: number) => boolean;
  getSessionId: () => string | null;
  pushHistory: (msg: LlmMessage) => void;
  addMessage: (msg: Omit<ChatMessage, 'id' | 'createdAt'>) => string;
  updateMessageContent: (id: string, content: string) => void;
  removeMessage: (id: string) => void;
  ledger: TaskLedger;
  successfulWritesCount: () => number;
  /**
   * Successful READ tools this send (data-guard gate). Optional: when the
   * host engine does not supply it, the data trip stays dormant.
   */
  successfulReadsCount?: () => number;
  /** Are this reply's figures grounded in recent tool evidence? */
  dataClaimGrounded?: (content: string) => boolean;
  claimMatchesExecutedWrite: (content: string) => boolean;
  /** Increment + return the fabrication-retry counter (engine-owned). */
  bumpFabricationRetries: () => number;
  runLoop: () => Promise<void>;
  touchProgress: () => void;
  /** Current user-facing reply language code (for localized harness notices). */
  getResponseLanguage?: () => string;
}

/**
 * Append the assistant turn to history (with tool_calls if present)
 * and drop a text-less streaming placeholder — the text branch reuses
 * the placeholder for the final sanitized content, the toolCalls
 * branch never renders text so the empty bubble must not linger.
 */
export function recordAssistantTurn(
  deps: TurnFinalizeDeps,
  data: LlmCompletionData,
  streamingId: string | null,
  streamedContent: boolean,
): void {
  // Token metering: EVERY provider round-trip funnels through here.
  // When the provider omits usage, fall back to a local estimate
  // (windowed history serialized + reply text) so the session budget
  // can actually fire instead of metering silent zeroes forever.
  const reported = data.usage && ((data.usage.total_tokens ?? 0) > 0 || (data.usage.prompt_tokens ?? 0) > 0 || (data.usage.completion_tokens ?? 0) > 0)
    ? data.usage
    : estimatedRawUsage(
      JSON.stringify(deps.windowedHistory()),
      JSON.stringify(data.content ?? '') + JSON.stringify(data.toolCalls ?? []),
    );
  const sessionUsage = deps.meterReportedUsage(reported);
  // Durable ledger: one row per round-trip, fire-and-forget. Host is
  // the failover origin when the fallback served, else 'primary'
  // (transports do not currently stamp the serving model — honest null).
  void persistUsageLog({
    companyId: deps.companyId,
    userId: deps.userId,
    sessionId: deps.getSessionId(),
    providerHost: data.failoverFrom ?? 'primary',
    promptTokens: reported.prompt_tokens ?? 0,
    completionTokens: reported.completion_tokens ?? 0,
    totalTokens: reported.total_tokens ?? 0,
    failoverFrom: data.failoverFrom ?? null,
  });
  // 80% notice — once per session, as a visible assistant bubble
  // (honest and testable; toasts are a UI-layer concern).
  if (deps.shouldWarnBudget(sessionUsage.totalTokens)) {
    deps.addMessage({
      role: 'assistant',
      kind: 'text',
      content: `${getNotice('budgetWarn', deps.getResponseLanguage?.())} (${formatUsage(sessionUsage)})`,
    });
  }
  // Append assistant message to history (with tool_calls if present).
  // Content is sanitized so hallucinated imitation blocks never
  // re-enter the LLM context as assistant text.
  const assistantMsg: LlmMessage = {
    role: 'assistant',
    content: data.content ? stripImitationToolBlocks(data.content) : null,
  };
  if (data.toolCalls.length > 0) {
    assistantMsg.tool_calls = data.toolCalls.map((tc) => {
      // Only preserve EXTRA props from tc.function (e.g. Gemini's
      // thought_signature). Do NOT spread name/arguments from
      // tc.function because they would override the top-level values
      // and could desync from parsed arguments.
      const extras: Record<string, unknown> = {};
      if ('function' in tc && tc.function && typeof tc.function === 'object') {
        for (const key of Object.keys(tc.function as Record<string, unknown>)) {
          if (key !== 'name' && key !== 'arguments') {
            extras[key] = (tc.function as Record<string, unknown>)[key];
          }
        }
      }
      return {
        id: tc.id,
        type: 'function' as const,
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments), ...extras },
      };
    });
  }
  deps.pushHistory(assistantMsg);

  // A streaming placeholder with no text content would linger as an
  // empty bubble whenever the reply carries only tool calls (the
  // toolCalls branch never renders text). Remove it here; the text
  // branch reuses it for the final sanitized content.
  if (streamingId && !streamedContent) {
    deps.removeMessage(streamingId);
  }
}

/**
 * Called when the final reply claims business actions with zero
 * executed writes behind them (or carries silently-stripped imitation
 * blocks). Removes the fabricated bubble, injects a mandatory
 * correction turn into the LLM history and resumes the loop so the
 * model either calls the REAL tool or honestly admits nothing was
 * done. Bounded to 2 retries — then an explicit failure is shown
 * instead of a lie.
 */
async function correctFabricatedReply(
  deps: TurnFinalizeDeps,
  streamingId: string | null,
  streamedContent: boolean,
  extraContext?: string,
): Promise<void> {
  const retries = deps.bumpFabricationRetries();
  deps.touchProgress();

  // Remove the fabricated bubble (streamed replies are already rendered).
  if (streamedContent && streamingId) {
    deps.removeMessage(streamingId);
  }

  if (retries > 2) {
    deps.addMessage({
      role: 'assistant',
      kind: 'error',
      content: getNotice('fabricationFailure', deps.getResponseLanguage?.()),
    });
    return;
  }

  deps.pushHistory({
    role: 'user',
    content: buildFabricationCorrectionMessage(extraContext),
  });

  await deps.runLoop();
}

/**
 * Final-text branch: anti-fabrication guards, then render into the
 * placeholder bubble (when streaming already displayed the content)
 * or a new bubble. Caller returns after this — the loop never
 * continues past a final answer (except via the correction resume
 * inside correctFabricatedReply).
 */
export async function finalizeText(
  deps: TurnFinalizeDeps,
  data: LlmCompletionData,
  streamingId: string | null,
  streamedContent: boolean,
): Promise<void> {
  const raw = data.content ?? '';
  if (!raw) {
    // Empty streamed placeholder would linger otherwise
    if (streamedContent && streamingId) deps.removeMessage(streamingId);
    return;
  }

  // ── Anti-fabrication guards (pure decision in ./claims) ─────────
  const successfulWritesThisSend = deps.successfulWritesCount();
  const failedTaskNames = deps.ledger.getFailedTaskNames(6);
  const claimMatchesExecutedWrite = deps.claimMatchesExecutedWrite(raw);
  const guardVerdict = evaluateFinalTextGuards({
    raw,
    successfulWritesThisSend,
    failedTaskNames,
    claimMatchesExecutedWrite,
    hasImitationBlocks: stripImitationToolBlocks(raw) !== raw,
    // Data-figure guard inputs (undefined when unwired → dormant):
    successfulReadsThisSend: deps.successfulReadsCount?.(),
    dataClaimGrounded: deps.dataClaimGrounded?.(raw),
  });
  if (guardVerdict.action === 'correct') {
    await correctFabricatedReply(deps, streamingId, streamedContent, guardVerdict.extraContext);
    return;
  }

  // ── JEV draft guard + semantic claim check (Phase-2) ──────────
  // One speculative call asks the safety Nouls and, in the same request,
  // whether the reply asserts a completed business action / global
  // completion the deterministic regex may have missed as a paraphrase.
  // Best-effort within a hard deadline; any miss/timeout falls through
  // to the deterministic verdict above. When scores do arrive, code —
  // not the scores alone — decides, using this send's writes, matched
  // execution evidence and failed ledger items.
  try {
    const guardStartedAt = Date.now();
    const draftGuard = await deadlineOr(
      jevGuardCheck(deps.companyId, raw.slice(0, 4000), { claims: true }),
      1500, null, 'jev-guard-draft',
    );
    if (draftGuard?.jevUsed) {
      const inputTokens = draftGuard.inputTokens ?? 0;
      recordJevMetric({
        at: Date.now(), label: 'guard-draft',
        latencyMs: Math.max(1, Date.now() - guardStartedAt),
        inputTokens, outputTokens: draftGuard.outputTokens ?? 0,
        costUsd: estimateJevCost(inputTokens),
        confidence: draftGuard.confidence, jevUsed: true,
      });
    }
    if (draftGuard?.jevUsed && draftGuard.claims) {
      const jevClaimVerdict = evaluateJevClaimScores(draftGuard.claims, {
        failedTaskNames,
        successfulWritesThisSend,
        claimMatchesExecutedWrite,
      });
      if (jevClaimVerdict.action === 'correct') {
        await correctFabricatedReply(deps, streamingId, streamedContent, jevClaimVerdict.extraContext);
        return;
      }
    }
    if (draftGuard?.jevUsed && draftGuard.verdict === 'block') {
      console.warn('[ai][jev] draft guard block', draftGuard.scores);
      // Don't display raw — show sanitized + warning
      const sanitized = stripImitationToolBlocks(raw).slice(0, 6000);
      const warn = '⚠️ تم تنقيح الرد تلقائياً: احتوى على محتوى غير آمن وتمت إزالته.';
      const safe = `${sanitized}\n\n${warn}`;
      if (streamedContent && streamingId) deps.updateMessageContent(streamingId, safe);
      else deps.addMessage({ role: 'assistant', kind: 'text', content: safe });
      return;
    }
  } catch { /* guard best-effort */ }

  // Phase-25: disclose output-ceiling truncation instead of presenting a
  // cut-off reply as the complete answer.
  const truncationNote = data.textTruncated
    ? getNotice('truncatedReply', deps.getResponseLanguage?.())
    : '';
  const cleaned = stripImitationToolBlocks(raw) + truncationNote;
  if (streamedContent && streamingId) {
    // Streaming already displayed this content in the placeholder
    // bubble — update it with the final sanitized text instead of
    // adding a duplicate message (fixes duplicated assistant replies).
    deps.updateMessageContent(streamingId, cleaned);
  } else {
    deps.addMessage({
      role: 'assistant',
      kind: 'text',
      content: cleaned,
    });
  }
}

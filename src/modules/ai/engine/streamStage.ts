/**
 * streamStage — provider streaming stage (Phase-17 extraction from
 * chatEngine.drainStreaming + completeFallback).
 *
 * Opens the provider stream behind a placeholder bubble, drains it
 * with manual next() so the generator's done-value is captured (a
 * failed done-result means the provider aborted mid-report — the
 * partial chunks must NOT be presented as a complete success), races
 * the drain against the hard stream ceiling (a stuck drain is
 * abandoned, never awaited — a pending next() cannot be freed by
 * generator.return()), and routes EVERY failure shape (failed done,
 * empty stream, mid-stream throw, timeout) to the shared
 * non-streaming fallback. The placeholder/streaming flags are reset
 * on every fallback path so the fresh answer renders as a NEW bubble
 * instead of writing into the removed placeholder (the
 * swallowed-fallback-answer P1). Never throws for provider failures —
 * they become an honest failed response for runLoop's retry path.
 *
 * Engine coupling arrives via deps (store ops, messages builder,
 * abort flag, progress touch); the provider transport (`aiApi`) and
 * pure helpers are imported directly (mockable).
 */
import { aiApi } from '../api';
import { deadlineOr } from './deadline';
import { traceSend } from './sendTrace';
import { stripImitationToolBlocks } from './claims';
import {
  MAX_COMPLETION_TOKENS,
  STREAM_TOTAL_TIMEOUT_MS,
  reconstructResponseFromChunks,
  type ProviderResponse,
  type StreamOutcome,
} from './streaming';
import type { ChatMessage, LlmMessage, LlmStreamChunk, LlmTool } from '../types';

export interface StreamStageDeps {
  companyId: string;
  touchProgress: () => void;
  buildMessages: () => LlmMessage[];
  /** Stop-button flag: read + reset (engine-owned). */
  consumeAbort: () => boolean;
  addMessage: (msg: Omit<ChatMessage, 'id' | 'createdAt'>) => string;
  updateMessageContent: (id: string, content: string) => void;
  removeMessage: (id: string) => void;
}

/**
 * Non-streaming provider call shared by the three stream-failure
 * paths (failed done-result, empty stream, mid-stream throw). Was
 * three byte-identical inline blocks — the flags reset existed in
 * one twin but not the others (the swallowed-fallback-answer P1).
 * One definition now.
 */
async function completeFallback(
  deps: StreamStageDeps,
  llmTools: LlmTool[],
): Promise<ProviderResponse> {
  deps.touchProgress();
  const response = await deadlineOr(
    aiApi.complete({
      companyId: deps.companyId,
      messages: deps.buildMessages(),
      tools: llmTools.length > 0 ? llmTools : undefined,
      temperature: 0.2,
      maxTokens: MAX_COMPLETION_TOKENS,
    }) as Promise<ProviderResponse | null>,
    90000,
    null,
    'complete-fallback',
  );
  if (!response) throw new Error('مهلة 90 ثانية — المزوّد لم يرد على المسار غير المتدفق');
  deps.touchProgress();
  return response;
}

/**
 * Streaming stage: opens the provider stream behind a placeholder
 * bubble, drains it (manual next() so the done-value is captured),
 * and falls back to completeFallback on every failure shape.
 */
export async function drainStreamingStage(
  deps: StreamStageDeps,
  llmTools: LlmTool[],
): Promise<StreamOutcome> {
  let response: ProviderResponse;
  let streamingId: string | null = null;
  // Tracks whether the streaming placeholder received real text
  // content. If so, the placeholder IS the final assistant bubble —
  // adding a second message below would render the text twice.
  let streamedContent = false;
  let contentAcc = '';

  try {
    traceSend('stream-start');
    const streamGen = aiApi.startStream({
      companyId: deps.companyId,
      messages: deps.buildMessages(),
      tools: llmTools.length > 0 ? llmTools : undefined,
      temperature: 0.2,
      maxTokens: MAX_COMPLETION_TOKENS,
    });

    // Streaming placeholder so the user sees content appear.
    streamingId = deps.addMessage({
      role: 'assistant',
      kind: 'text',
      content: '',
    });

    const chunks: LlmStreamChunk[] = [];
    // Incremental accumulation + throttled flushes: re-joining every chunk
    // was O(n²) and each chunk triggered a full message-list render.
    // Phase-1: cap placeholder paints at ~10fps — imperceptible for
    // typewriter text, ~6x fewer store writes / markdown-safe strips, and
    // the final text is always rendered from the completed response.
    const sid = streamingId;
    const FLUSH_MIN_MS = 100;
    let flushPending = false;
    let lastFlushAt = 0;
    const visibleStreamingContent = () =>
      // stripImitationToolBlocks only ever removes bracketed markers; skip
      // the regex scan entirely on the overwhelmingly common plain path.
      contentAcc.includes('[') ? stripImitationToolBlocks(contentAcc) : contentAcc;
    const scheduleFlush = () => {
      if (flushPending) return;
      flushPending = true;
      const run = () => {
        flushPending = false;
        lastFlushAt = Date.now();
        deps.updateMessageContent(sid, visibleStreamingContent());
      };
      const fire = () => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
        else run();
      };
      const wait = Math.max(0, FLUSH_MIN_MS - (Date.now() - lastFlushAt));
      if (wait > 0) setTimeout(fire, wait);
      else fire();
    };

    // Stream watchdog: race the drain against a hard ceiling. A stuck
    // `for await` (lost done-event, dead IPC, hung provider) can NOT
    // be freed by generator.return() — a pending next() stays pending
    // — so the timed-out drain is ABANDONED, not awaited. Its late
    // settlement, if any, only touches the placeholder id + local
    // array: harmless after we fall through to the complete()
    // fallback. Returns 'stopped' when the user pressed stop.
    //
    // The loop is driven with manual next() (not `for await`) so the
    // generator's DONE VALUE is captured. The main process ends an
    // aborted stream with {success:false, error} — `for await`
    // silently discarded that value, so a half-delivered report
    // became a successful final response. Now a failed done-result
    // routes to the honest complete() fallback instead of presenting
    // truncation as success.
    // Holder object (not a captured `let`): property narrowing is
    // reset by the `await Promise.race` below, so the declared type
    // applies at the check.
    const streamDoneBox: { result: { success: boolean; error?: string } | null } = { result: null };
    const drainStream = async (): Promise<'drained' | 'stopped'> => {
      for (;;) {
        const step = await streamGen.next();
        if (step.done) {
          const doneValue = step.value as unknown as { success: boolean; error?: string } | undefined;
          streamDoneBox.result = doneValue ?? null;
          return 'drained';
        }
        const chunk = step.value;
        // Stop button: finalize the partial text and end the request.
        if (deps.consumeAbort()) {
          // Drain the generator so its cleanup (listener removal) runs.
          void streamGen.return?.({ success: false, error: 'stopped' }).catch(() => {});
          if (streamedContent && streamingId) {
            deps.updateMessageContent(streamingId, stripImitationToolBlocks(contentAcc));
          }
          return 'stopped';
        }
        chunks.push(chunk);
        deps.touchProgress();
        if (chunk.type === 'content' && chunk.content) {
          if (!streamedContent) traceSend('first-chunk');
          streamedContent = true;
          contentAcc += chunk.content;
          scheduleFlush();
        }
      }
    };
    const drainOutcome = await Promise.race([
      drainStream(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), STREAM_TOTAL_TIMEOUT_MS)),
    ]);
    traceSend(`stream-end:${drainOutcome}`);
    if (drainOutcome === 'timeout') {
      void streamGen.return?.({ success: false, error: 'stream timeout' }).catch(() => {});
      throw new Error('انتهت مهلة البث (120 ثانية) دون اكتمال — تم التحويل للطلب المباشر');
    }
    if (drainOutcome === 'stopped') {
      deps.addMessage({
        role: 'assistant',
        kind: 'text',
        content: '⏹️ أوقفت التوليد بطلبك — المحتوى أعلاه جزئي.',
      });
      return { outcome: 'stopped' };
    }

    // A failed done-result means the provider aborted mid-report
    // (timeout/overload) — the partial chunks must NOT be presented
    // as a complete success. Route to the honest non-streaming
    // fallback; the transient-retry in runLoop still applies to its
    // error text.
    if (streamDoneBox.result && !streamDoneBox.result.success) {
      if (streamingId) {
        deps.removeMessage(streamingId);
      }
      deps.touchProgress();
      // The failed stream's partial text died with its placeholder:
      // reset the streaming flags so the fallback renders its FRESH
      // content as a NEW bubble instead of updating the removed one
      // (which would silently swallow the answer).
      streamingId = null;
      streamedContent = false;
      contentAcc = '';
      response = await completeFallback(deps, llmTools);
    } else if (chunks.length > 0) {
      response = { success: true, data: reconstructResponseFromChunks(chunks) };
    } else {
      // Empty stream — fall back to non-streaming, remove placeholder
      deps.removeMessage(streamingId);
      deps.touchProgress();
      response = await completeFallback(deps, llmTools);
    }
  } catch {
    // Streaming failed — remove placeholder, fall back to
    // non-streaming. Reset the streaming flags here exactly like the
    // failed-done path — otherwise the complete() answer below is
    // written into the REMOVED placeholder and never seen.
    if (streamingId) {
      deps.removeMessage(streamingId);
    }
    streamingId = null;
    streamedContent = false;
    contentAcc = '';
    deps.touchProgress();
    // Never-throws contract: if the fallback itself fails, surface an
    // honest failed response for runLoop's transient-retry/error path
    // instead of escaping this stage.
    try {
      response = await completeFallback(deps, llmTools);
    } catch (fallbackErr) {
      response = {
        success: false,
        error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
      };
    }
  }

  return { outcome: 'responded', response, streamingId, streamedContent };
}

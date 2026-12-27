import { useEffect, useRef, useCallback, useMemo, useState } from 'react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useAppStore } from '@/core/store';
import { useAiStore } from '../store';
import { getChatEngine } from '../engine/chatEngine';
import { aiPersistence } from '../api/persistence';
import { prefetchEntityCache } from '../entityResolver';
import { registerNavigator, unregisterNavigator, navigateTo } from '../engine/navigationBridge';
import { useNavigate } from 'react-router-dom';
import { MessageBubble } from './MessageBubble';
import { ChatInput } from './ChatInput';
import { ProcessingStatus } from './ProcessingStatus';
import { Bot, Eye, EyeOff, History, Play, Sparkles, Trash2, X } from 'lucide-react';
import { computeStepVisibility } from '../engine/stepVisibility';
import { findResumableBatches, clearQueue } from '../api/batch';
import { useToastStore } from '@/core/store/toastStore';
import { isBatchActive } from '../engine/batchRunner';
import type { JobBatchSummary } from '../api/batchTypes';
import { extractSuggestions, type Suggestion } from '../suggestions/suggestionEngine';
import type { PreparedAttachment } from '../attachments/attachmentTypes';
import { cn } from '@/core/utils';

/**
 * Stall ceiling: must exceed every legitimate timeout on the request path
 * (provider 90s, renderer stream watchdog 120s) so only a genuinely wedged
 * cycle — zero heartbeat for this long while "processing" — is recovered.
 */
const STALL_LIMIT_MS = 300_000;
const STALL_CHECK_MS = 10_000;

export function ChatPanel() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const messages = useAiStore((s) => s.messages);
  const isProcessing = useAiStore((s) => s.isProcessing);
  const scrollRef = useRef<HTMLDivElement>(null);
  const engine = getChatEngine();

  // Register navigator for navigation tools
  useEffect(() => {
    registerNavigator(navigate);
    return () => unregisterNavigator();
  }, [navigate]);

  // Warm the entity cache in the background so the first message doesn't pay
  // the cold-fetch cost of every entity type (fire-and-forget, cached 30s).
  const companyId = useAppStore((s) => s.activeCompany?.id ?? '');
  useEffect(() => {
    if (companyId) prefetchEntityCache(companyId);
  }, [companyId]);

  // Tenant guard: discard the engine's LLM history when the ACTIVE company
  // changes — the singleton otherwise leaks the previous tenant's context
  // (documents, VAT rate, entities) into the new company's requests.
  useEffect(() => {
    if (companyId) getChatEngine().ensureCompanyScope(companyId);
  }, [companyId]);

  // Phase-1 smart stick-to-bottom: follow new content only while the reader
  // is already near the bottom. Scrolling up to re-read history during a
  // long stream must not yank the viewport back on every chunk.
  const stickToBottomRef = useRef(true);
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);

  // Auto-scroll to bottom on new messages (when stuck)
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) {
      requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight;
      });
    }
  }, [messages, isProcessing]);

  // Autosave failure banner: a silently failed save loses the whole
  // conversation on close with no hint why the history drawer is empty.
  // Sticky banner — cleared only when a later save succeeds.
  const [saveFailed, setSaveFailed] = useState(false);

  // Work-steps visibility (2026-12-27 directive): by DEFAULT the user sees
  // only the final result of each turn — intermediate thinking/search steps
  // and mid-turn narration fold away. The toggle re-shows every step for
  // users who want the machinery visible. Errors and write confirmations
  // stay visible in both modes (enforced in MessageBubble).
  const [showSteps, setShowSteps] = useState(false);
  const stepVisibility = useMemo(() => computeStepVisibility(messages), [messages]);
  const runAutosave = useCallback(() => {
    void aiPersistence.saveCurrentSession().then((ok) => {
      setSaveFailed(!ok);
    });
  }, []);

  // Persist conversation when a processing cycle finishes (true → false).
  // Also records cycle boundaries for the status pill (elapsed timer while
  // busy, explicit "reply complete" notice right after).
  const [processingStartedAt, setProcessingStartedAt] = useState<number | null>(null);
  const [lastCompletedAt, setLastCompletedAt] = useState<number | null>(null);
  const wasProcessing = useRef(false);
  useEffect(() => {
    if (!wasProcessing.current && isProcessing) {
      setProcessingStartedAt(Date.now());
    }
    if (wasProcessing.current && !isProcessing) {
      setLastCompletedAt(Date.now());
      setProcessingStartedAt(null);
      if (messages.length > 0) {
        runAutosave();
      }
    }
    wasProcessing.current = isProcessing;
  }, [isProcessing, messages.length, runAutosave]);

  // Stall watchdog: the engine touches its heartbeat on every chunk, tool
  // completion and iteration. If it claims to be processing but nothing
  // moved for longer than every legitimate timeout on the path (provider
  // 90s, stream watchdog 120s), the cycle is genuinely wedged — force
  // recovery so the input is re-enabled and the user can always type the
  // next request instead of staring at an eternal spinner.
  useEffect(() => {
    const id = setInterval(() => {
      const st = useAiStore.getState();
      if (!st.isProcessing) return;
      if (Date.now() - getChatEngine().lastProgressAt > STALL_LIMIT_MS) {
        getChatEngine().recoverStuck(t('ai.stalledRecovered'));
      }
    }, STALL_CHECK_MS);
    return () => clearInterval(id);
  }, [t]);

  // Auto-save on navigation away (beforeunload)
  useEffect(() => {
    const handleBeforeUnload = () => {
      if (useAiStore.getState().messages.length > 0) {
        aiPersistence.saveCurrentSession();
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, []);

  // Periodic auto-save every 60 seconds while there are messages
  useEffect(() => {
    if (messages.length === 0) return;
    const interval = setInterval(runAutosave, 60000);
    return () => clearInterval(interval);
  }, [messages.length, runAutosave]);

  // Get the last assistant message for regenerate + suggestion chips.
  // P3 fix: computed over the SAME filtered array the render maps over.
  // The old code indexed the unfiltered `messages` but the render compared
  // the FILTERED idx — identical today (the filter never drops anything),
  // but the first dropped message would have attached suggestions/regenerate
  // to the wrong bubble. Single source of truth below.
  const visibleMessages = useMemo(
    () => messages.filter((m): m is NonNullable<typeof m> => !!m && typeof (m as { role?: unknown }).role === 'string'),
    [messages],
  );
  const lastAssistantIndex = useMemo(() => {
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      const m = visibleMessages[i];
      if (m && m.role === 'assistant') return i;
    }
    return -1;
  }, [visibleMessages]);

  // C2 render window: reconciliation is O(N) per store update (memoized
  // bubbles skip paint, but the parent still diffs all N children on every
  // chunk flush). Cap MOUNTED bubbles at the newest RENDER_WINDOW with an
  // expander — engine history, persistence and suggestions keep seeing the
  // full list. lastAssistantIndex stays in full-list coordinates; the map
  // below offsets by the hidden prefix length.
  const RENDER_WINDOW = 100;
  const [renderLimit, setRenderLimit] = useState(RENDER_WINDOW);
  const firstMessageId = visibleMessages[0]?.id;
  useEffect(() => {
    // New/loaded conversation (or emptied store) → back to the tail window.
    setRenderLimit(RENDER_WINDOW);
  }, [firstMessageId]);
  const hiddenCount = Math.max(0, visibleMessages.length - renderLimit);
  const renderedMessages = hiddenCount > 0 ? visibleMessages.slice(-renderLimit) : visibleMessages;

  const handleSend = useCallback(async (text: string, attachments: PreparedAttachment[] = []) => {
    // A fresh user turn always re-sticks to the bottom.
    stickToBottomRef.current = true;
    await engine.send(text, attachments);
  }, [engine]);

  const handleStop = useCallback(() => {
    getChatEngine().requestStop();
  }, []);

  const handleConfirm = useCallback(async (callId: string, approved: boolean) => {
    await engine.resolveConfirmation(callId, approved);
  }, [engine]);

  const handleRegenerate = useCallback(async () => {
    // Engine-owned: drops the previous user/assistant pair from BOTH the
    // transcript and the LLM history before re-sending (the old path called
    // send() directly and duplicated the user turn every click).
    await engine.regenerate();
  }, [engine]);

  // ── Resumable batches banner (Package D) ─────────────────────────────
  // Batches persist in Postgres; after a restart the worker is gone but the
  // rows remain running/paused. Offer one-tap resume instead of losing them.
  const [resumable, setResumable] = useState<JobBatchSummary[]>([]);
  const [resumeDismissed, setResumeDismissed] = useState(false);
  useEffect(() => {
    // Re-evaluate when a run finishes: a completed batch must disappear from
    // the resumable banner (and a genuinely resumable one appears promptly).
    if (!companyId || isProcessing) return;
    let cancelled = false;
    void findResumableBatches().then((list) => {
      // Hide batches this renderer already drives — resuming those would
      // stack a second worker on the same queue.
      if (!cancelled) setResumable(list.filter((b) => !isBatchActive(b.id)));
    });
    return () => {
      cancelled = true;
    };
  }, [companyId, isProcessing]);
  const handleResumeBatch = useCallback(async (batchId: string) => {
    setResumable((prev) => prev.filter((b) => b.id !== batchId));
    await engine.resumeBatchById(batchId);
  }, [engine]);

  // ── Zero the queue ───────────────────────────────────────────────────
  // Two-step confirm (no modal dependency): first click arms, second click
  // fires. Cancels every live batch, parks their queued items and closes
  // stuck partials — history rows stay for audit.
  const addToast = useToastStore((s) => s.addToast);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const clearTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (clearTimer.current) clearTimeout(clearTimer.current);
  }, []);
  const handleClearQueue = useCallback(async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      if (clearTimer.current) clearTimeout(clearTimer.current);
      clearTimer.current = setTimeout(() => setConfirmClear(false), 6000);
      return;
    }
    if (clearTimer.current) {
      clearTimeout(clearTimer.current);
      clearTimer.current = null;
    }
    setConfirmClear(false);
    setClearing(true);
    try {
      const res = await clearQueue();
      if (res.success && res.data) {
        setResumable([]);
        addToast('success', t('ai.batch.cleared', {
          cancelled: res.data.cancelled,
          skipped: res.data.skipped,
          cleared: res.data.cleared,
        }));
      } else {
        addToast('error', t('ai.batch.clearError'));
      }
    } catch {
      addToast('error', t('ai.batch.clearError'));
    } finally {
      setClearing(false);
    }
  }, [confirmClear, addToast, t]);

  // Suggestions for the last assistant message — interactive action chips
  const lastAssistantSuggestions = useMemo<Suggestion[]>(() => {
    if (lastAssistantIndex < 0 || isProcessing) return [];
    const msg = visibleMessages[lastAssistantIndex];
    if (!msg || msg.role !== 'assistant' || msg.kind === 'error') return [];
    return extractSuggestions(msg);
  }, [visibleMessages, lastAssistantIndex, isProcessing]);

  const handleSuggestion = useCallback((suggestion: Suggestion) => {
    if (suggestion.type === 'navigate' && suggestion.path) {
      navigateTo(suggestion.path);
      return;
    }
    if (suggestion.type === 'prompt' && suggestion.promptKey) {
      void engine.send(t(suggestion.promptKey));
    }
  }, [engine, t]);

  // ── Empty state — welcome hero with starter prompts ─────────────────────────
  if (messages.length === 0) {
    return (
      <div className="flex flex-col h-full min-h-0 bg-zinc-50/50 dark:bg-zinc-900">
        {/* Hero */}
        <div className="flex-1 flex flex-col items-center justify-center px-4 sm:px-6 py-8 min-h-0">
          <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-3xl bg-gradient-to-br from-primary-500 to-primary-700 flex items-center justify-center mb-5 shadow-lift">
            <Sparkles className="w-8 h-8 sm:w-10 sm:h-10 text-white" />
          </div>
          <h2 className="text-xl sm:text-2xl font-bold text-zinc-900 dark:text-zinc-50 mb-2 text-center">
            {t('ai.title')}
          </h2>
          <p className="text-sm sm:text-base text-zinc-500 dark:text-zinc-400 mb-8 text-center max-w-md leading-relaxed">
            {t('ai.subtitle')}
          </p>

          {/* Starter prompt cards — grid on desktop, list on mobile */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 w-full max-w-2xl">
            {[
              { key: 'sales', text: t('ai.suggestions.sales'), icon: Bot },
              { key: 'invoice', text: t('ai.suggestions.invoice'), icon: Sparkles },
              { key: 'stock', text: t('ai.suggestions.stock'), icon: Bot },
              { key: 'report', text: t('ai.suggestions.report'), icon: Sparkles },
            ].map((s) => (
              <button
                key={s.key}
                onClick={() => handleSend(s.text)}
                disabled={isProcessing}
                className={cn(
                  'group flex items-start gap-3 p-4 min-h-14 text-start rounded-2xl border transition-all',
                  'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900',
                  'hover:border-primary-300 dark:hover:border-primary-700 hover:shadow-lift active:scale-[0.98]',
                  'disabled:opacity-50 disabled:pointer-events-none'
                )}
              >
                <span className="mt-0.5 flex-shrink-0 w-8 h-8 rounded-xl bg-primary-50 dark:bg-primary-950/50 text-primary-600 dark:text-primary-400 flex items-center justify-center">
                  <s.icon size={15} />
                </span>
                <span className="flex-1 text-sm font-medium text-zinc-700 dark:text-zinc-200 leading-relaxed">
                  {s.text}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* Input */}
        <ProcessingStatus startedAt={processingStartedAt} completedAt={lastCompletedAt} />
        <ChatInput onSend={handleSend} onStop={handleStop} isProcessing={isProcessing} />
      </div>
    );
  }

  // ── Messages view ────────────────────────────────────────────────────────────
  return (
    <div className="flex flex-col h-full min-h-0 bg-zinc-50/50 dark:bg-zinc-900">
      {/* Autosave failure — sticky until a later save succeeds */}
      {saveFailed && (
        <div className="mx-3 mt-2 rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-500/40 dark:bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          {t('ai.errors.saveFailed')}
        </div>
      )}
      {/* Work-steps toggle — final results only by default; opt-in to reveal */}
      <div className="flex justify-end px-3 pt-2">
        <button
          type="button"
          onClick={() => setShowSteps((v) => !v)}
          aria-pressed={showSteps}
          className={cn(
            'inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium rounded-full border transition-colors',
            showSteps
              ? 'border-primary-300 dark:border-primary-700 bg-primary-50 dark:bg-primary-950/40 text-primary-700 dark:text-primary-300'
              : 'border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800/80 text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100',
          )}
        >
          {showSteps ? <EyeOff size={12} /> : <Eye size={12} />}
          {t(showSteps ? 'ai.steps.hide' : 'ai.steps.show')}
        </button>
      </div>
      {/* Messages scroll area — centered column, full width on mobile */}
      <div ref={scrollRef} onScroll={handleScroll} className="flex-1 overflow-y-auto min-h-0">
        <div className="max-w-3xl w-full mx-auto px-3 sm:px-4 py-4 space-y-5">
          {hiddenCount > 0 && (
            <div className="flex justify-center">
              <button
                onClick={() => setRenderLimit((l) => l + RENDER_WINDOW)}
                className="px-3 py-1.5 text-xs font-medium rounded-xl border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 active:scale-95"
              >
                {t('ai.showOlder', { count: hiddenCount })}
              </button>
            </div>
          )}
          {renderedMessages.map((msg, idx) => (
            <MessageBubble
              key={msg.id}
              message={msg}
              onConfirm={handleConfirm}
              streaming={isProcessing && idx + hiddenCount === lastAssistantIndex}
              isLastAssistant={idx + hiddenCount === lastAssistantIndex && !isProcessing}
              onRegenerate={idx + hiddenCount === lastAssistantIndex && !isProcessing ? handleRegenerate : undefined}
              suggestions={idx + hiddenCount === lastAssistantIndex ? lastAssistantSuggestions : undefined}
              onSuggestion={handleSuggestion}
              showSteps={showSteps}
              intermediate={!showSteps && stepVisibility.intermediateTextIds.has(msg.id)}
              hideReportCard={!showSteps && !!msg.toolCall?.report && !stepVisibility.finalReportIds.has(msg.id)}
            />
          ))}

          {/* Thinking indicator */}
          {isProcessing && messages[messages.length - 1]?.role === 'user' && (
            <div className="flex gap-3">
              <div className="w-9 h-9 rounded-2xl bg-gradient-to-br from-primary-500 to-primary-700 flex items-center justify-center text-white flex-shrink-0 shadow-lift">
                <Bot size={16} />
              </div>
              <div className="px-5 py-3 rounded-2xl rounded-bl-md bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 shadow-card">
                <div className="flex gap-1.5">
                  <span className="w-2 h-2 bg-primary-400 rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
                  <span className="w-2 h-2 bg-primary-400 rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
                  <span className="w-2 h-2 bg-primary-400 rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Resumable batches banner */}
      {resumable.length > 0 && !resumeDismissed && !isProcessing && (
        <div className="max-w-3xl w-full mx-auto px-3 sm:px-4 pb-2">
          <div className="flex items-center gap-2 rounded-2xl border border-gold-300 dark:border-gold-800 bg-gold-50 dark:bg-gold-900/20 px-3 py-2.5">
            <History size={15} className="flex-shrink-0 text-gold-700 dark:text-gold-300" />
            <span className="flex-1 text-xs font-medium text-gold-800 dark:text-gold-200">
              {t('ai.batch.resumeTitle')} ({resumable.length})
            </span>
            <div className="flex items-center gap-1.5">
              {resumable.slice(0, 2).map((b) => (
                <button
                  key={b.id}
                  onClick={() => void handleResumeBatch(b.id)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-xl bg-gradient-to-br from-primary-500 to-primary-700 text-white hover:shadow-lift active:scale-95"
                  title={b.title || b.id}
                >
                  <Play size={11} />
                  {t('ai.batch.resumeAction')}
                </button>
              ))}
              <button
                onClick={() => void handleClearQueue()}
                disabled={clearing}
                className={cn(
                  'inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-xl border transition-all active:scale-95 disabled:opacity-50',
                  confirmClear
                    ? 'border-danger-400 dark:border-danger-600 bg-danger-500 text-white hover:shadow-lift'
                    : 'border-gold-300 dark:border-gold-800 text-gold-800 dark:text-gold-200 hover:bg-gold-100 dark:hover:bg-gold-900/40'
                )}
                title={confirmClear ? t('ai.batch.confirmClear') : t('ai.batch.clearQueue')}
              >
                <Trash2 size={11} />
                {clearing ? t('ai.batch.clearing') : confirmClear ? t('ai.batch.confirmClear') : t('ai.batch.clearQueue')}
              </button>
              <button
                onClick={() => setResumeDismissed(true)}
                className="p-1.5 rounded-xl text-gold-600 dark:text-gold-400 hover:bg-gold-100 dark:hover:bg-gold-900/40"
                title={t('ai.batch.dismiss')}
                aria-label={t('ai.batch.dismiss')}
              >
                <X size={13} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Input */}
      <ProcessingStatus startedAt={processingStartedAt} completedAt={lastCompletedAt} />
      <ChatInput onSend={handleSend} onStop={handleStop} isProcessing={isProcessing} />
    </div>
  );
}

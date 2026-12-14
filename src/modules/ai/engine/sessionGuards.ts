/**
 * sessionGuards — tenant-scope guard + stall watchdog (Phase-19
 * extraction from chatEngine.ensureCompanyScope and the
 * requestStop/consumeAbort/touchProgress/stallSignature/recoverStuck
 * cluster).
 *
 * Company-scope guard: the engine is a singleton, but its history
 * belongs to ONE tenant. When the active company changes mid-session,
 * the old conversation's context (entities, documents, VAT rate)
 * silently leaks into the new company's requests — a cross-tenant
 * data-hygiene bug. A switch discards LLM history + caches, bumps the
 * recovery epoch (an in-flight old-tenant loop dies at its next epoch
 * check), and detaches the store session id (the next save would
 * otherwise re-scope the OLD company's session row to the new tenant,
 * leaking the entire old transcript). The UI transcript itself is
 * preserved — it is already persisted per-company.
 *
 * Stall watchdog: `touchProgress` stamps every observed forward
 * heartbeat; the UI watchdog compares `stallSignature()` against the
 * clock and calls `recoverStuck` only when the engine claims to be
 * processing but nothing moved beyond every legitimate timeout on
 * the path. Recovery stops the generation, terminates pending
 * confirmation cards honestly (error card + matching tool result, so
 * no tool_call dangles), bumps the epoch, and clears the busy flag.
 *
 * All engine fields stay engine-owned behind deps callbacks; the
 * decision logic and exact strings live here.
 */
import { clearLiveContextCache } from './liveContext';
import type { ChatMessage, PendingToolCall } from '../types';

// ── Company-scope guard ─────────────────────────────────────────────

export interface CompanyScopeDeps {
  scopedCompanyId: () => string | null;
  setScopedCompanyId: (id: string) => void;
  /** Drop LLM history, pending writes, caches, ledger, and usage meters. */
  clearTenantState: () => void;
  /** Bump the recovery generation (kills in-flight old-tenant work). */
  bumpEpoch: () => void;
  /** Detach the store session id from the old company's session row. */
  setSessionIdNull: () => void;
}

export function ensureCompanyScopeGuard(
  deps: CompanyScopeDeps,
  companyId: string,
): void {
  const scoped = deps.scopedCompanyId();
  if (scoped === null) {
    deps.setScopedCompanyId(companyId);
    return;
  }
  if (scoped === companyId) return;
  // Different tenant — drop LLM history + caches; keep the UI transcript
  // (already persisted per-company) but the model starts clean.
  deps.setScopedCompanyId(companyId);
  deps.clearTenantState();
  clearLiveContextCache();
  deps.bumpEpoch();
  deps.setSessionIdNull();
}

// ── Stall watchdog ──────────────────────────────────────────────────

export interface WatchdogDeps {
  getAbortRequested: () => boolean;
  setAbortRequested: (v: boolean) => void;
  setLastProgressAt: (t: number) => void;
  lastProgressAt: () => number;
  iterationCount: () => number;
  historyLength: () => number;
  pendingWritesCount: () => number;
  pendingWriteCalls: () => ReadonlyArray<PendingToolCall>;
  clearPendingWriteCalls: () => void;
  clearFailedWriteAttempts: () => void;
  bumpEpoch: () => void;
  findMessageIdByCallId: (callId: string) => string | undefined;
  updateToolCall: (messageId: string, patch: Partial<PendingToolCall>) => void;
  pushToolResultAfterPartner: (callId: string, content: string) => void;
  addMessage: (msg: Omit<ChatMessage, 'id' | 'createdAt'>) => string;
  setProcessing: (v: boolean) => void;
}

/** Request the current generation to stop at the next safe point. */
export function requestStopWatchdog(deps: WatchdogDeps): void {
  deps.setAbortRequested(true);
}

/** Read-and-reset the stop flag (one consumption per check point). */
export function consumeAbortWatchdog(deps: WatchdogDeps): boolean {
  const was = deps.getAbortRequested();
  deps.setAbortRequested(false);
  return was;
}

/** Stamp the stall heartbeat (last observed forward progress). */
export function touchProgressWatchdog(deps: WatchdogDeps): void {
  deps.setLastProgressAt(Date.now());
}

/** Diagnostic snapshot the UI watchdog compares against the clock. */
export function stallSignatureWatchdog(
  deps: WatchdogDeps,
): Record<string, unknown> {
  return {
    iterationCount: deps.iterationCount(),
    historyLength: deps.historyLength(),
    pendingWrites: deps.pendingWritesCount(),
    msSinceProgress: Date.now() - deps.lastProgressAt(),
  };
}

/**
 * Force-recover a wedged cycle: stop any in-flight generation, clear
 * the busy flag (which re-enables the input), and leave an honest
 * message. Called ONLY by the UI stall watchdog — never by the
 * engine itself.
 */
export function recoverStuckWatchdog(deps: WatchdogDeps, message: string): void {
  const sig = stallSignatureWatchdog(deps);
  console.warn('[ai] stall watchdog: no engine progress for', sig.msSinceProgress, 'ms — forcing recovery', sig);
  deps.setAbortRequested(true);
  deps.clearFailedWriteAttempts();
  // Terminate pending confirmation cards honestly instead of leaving
  // them blocking every future send (the pending guard) while their
  // loop is dead. Cards flip to error in the UI and the wire gets a
  // matching tool result so no tool_call is left dangling.
  for (const pending of deps.pendingWriteCalls()) {
    const msgId = deps.findMessageIdByCallId(pending.callId);
    if (msgId) {
      deps.updateToolCall(msgId, {
        status: 'error',
        resultSummary: 'أُلغيت العملية باسترداد الجلسة (انتهت المهلة) — لم تُنفَّذ',
      });
    }
    deps.pushToolResultAfterPartner(
      pending.callId,
      'خطأ: أُلغيت العملية باسترداد الجلسة بعد انتهاء مهلة التنفيذ — لم تُنفَّذ. لا تعِد إنشاءها دون طلب جديد صريح من المستخدم.',
    );
  }
  deps.clearPendingWriteCalls();
  deps.bumpEpoch();
  deps.addMessage({ role: 'assistant', kind: 'error', content: message });
  deps.setProcessing(false);
  touchProgressWatchdog(deps);
}

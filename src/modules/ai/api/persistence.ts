import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { aiApi } from './index';
import { useAiStore } from '../store';
import { stableStringify } from '../engine/stableStringify';
import type { AiChatSessionSummary, ChatMessage, ToolCallStatus } from '../types';
import ar from '@/core/i18n/ar.json';
import en from '@/core/i18n/en.json';

/**
 * Chat persistence helpers — renderer-side wrappers around the ai:* IPC
 * persistence channels. Keeps the zustand store in sync with the DB.
 *
 * Stale tool-call states are normalized on load: a persisted
 * 'pending-confirmation' or 'executing' call can never be resumed after
 * reload (the engine's LLM history is gone), so it is demoted to a terminal
 * state instead of showing a dead confirmation card.
 */

const STALE_STATUS_MAP: Partial<Record<ToolCallStatus, ToolCallStatus>> = {
  'pending-confirmation': 'rejected',
  executing: 'error',
};

/**
 * P3 fix: locale-aware lookup without the React hook (this module runs
 * outside components). The old hardcoded Arabic strings were untranslated
 * for EN users and invisible to the i18n balance test.
 */
function pt(key: 'staleRejected' | 'staleError'): string {
  const lang = useAppStore.getState().language;
  const dict = (lang === 'en' ? en : ar) as Record<string, unknown>;
  const ai = (dict.ai || {}) as Record<string, unknown>;
  const sessions = (ai.sessions || {}) as Record<string, unknown>;
  const v = sessions[key];
  return typeof v === 'string' ? v : key;
}

function normalizeLoadedMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter((m): m is ChatMessage => !!m && typeof m.role === 'string').map((m) => {
    if (!m.toolCall) return m;
    const staleTo = STALE_STATUS_MAP[m.toolCall.status];
    if (!staleTo) return m;
    return {
      ...m,
      toolCall: {
        ...m.toolCall,
        status: staleTo,
        resultSummary:
          staleTo === 'rejected' ? pt('staleRejected') : pt('staleError'),
      },
    };
  });
}

function deriveTitle(messages: ChatMessage[]): string | null {
  const firstUser = messages.find((m) => m && m.role === 'user' && m.content?.trim());
  if (!firstUser) return null;
  const text = firstUser.content.trim().replace(/\s+/g, ' ');
  return text.length > 60 ? text.slice(0, 60) + '…' : text;
}

function currentContext(): { companyId: string; userId: string } | null {
  const companyId = useAppStore.getState().activeCompany?.id;
  const userId = useAuthStore.getState().user?.id;
  if (!companyId || !userId) return null;
  return { companyId, userId };
}

/**
 * Cheap fingerprint of a conversation snapshot. Saves are full rewrites
 * (DELETE + batch INSERT), so we skip them entirely when nothing observable
 * changed since the last successful save — the 60s autosave and the
 * end-of-cycle save become no-ops instead of O(N) writes.
 */
function snapshotFingerprint(sessionId: string | null, messages: ChatMessage[]): string {
  // Full stable fingerprint: a skipped save must never hide a real change.
  // resultSummary/argsSummary/args/batchId/kind/toolName changes all count.
  return `${sessionId ?? '∅'}|${stableStringify(messages.map((m) => ({
    id: m.id,
    role: m.role,
    kind: m.kind ?? null,
    content: m.content ?? '',
    createdAt: m.createdAt ?? null,
    toolCall: m.toolCall
      ? {
        callId: m.toolCall.callId,
        toolName: m.toolCall.toolName,
        label: m.toolCall.label,
        args: m.toolCall.args ?? null,
        argsSummary: m.toolCall.argsSummary ?? null,
        status: m.toolCall.status,
        dangerLevel: m.toolCall.dangerLevel,
        resultSummary: m.toolCall.resultSummary ?? null,
        batchId: m.toolCall.batchId ?? null,
        // Structured report payload (table/chart) — title+size marker is
        // enough: the payload is immutable once attached at tool success.
        report: m.toolCall.report ? `${m.toolCall.report.title}:${m.toolCall.report.rows.length}` : null,
      }
      : null,
    attachments: m.attachments ?? null,
  })))}`;
}

interface PersistenceSnapshot {
  messages: ChatMessage[];
  sessionId: string | null;
  companyId: string;
  userId: string;
  generation: number;
}

let lastSavedFingerprint: string | null = null;
/**
 * Phase-0 append-only tracking (count-based, replaces the old createdAt
 * high-water mark — createdAt is a millisecond timestamp, NOT a sort
 * position: messages sharing the max millisecond were silently filtered
 * out of appends, and sort_order restarted at 0 in the bridge).
 * `lastSavedCount` = number of persisted messages for the current
 * session; `lastSavedPrefixFingerprint` = fingerprint of exactly those
 * messages, so appends happen only when the persisted prefix is
 * byte-identical (any edit/regeneration falls back to a full replace).
 */
let lastSavedCount: number | null = null;
let lastSavedPrefixFingerprint: string | null = null;
let saveInFlight: Promise<boolean> | null = null;
let saveRequestedWhileInFlight = false;
let persistenceGeneration = 0;
/** Snapshot captured synchronously by the newest saveCurrentSession call. */
let pendingSnapshot: PersistenceSnapshot | null = null;

async function runSave(snapshot?: PersistenceSnapshot): Promise<boolean> {
  const liveContext = currentContext();
  if (!liveContext) return false;
  const store = useAiStore.getState();
  const messages = snapshot?.messages ?? store.messages;
  let sessionId = snapshot ? snapshot.sessionId : store.sessionId;
  const ctx = snapshot
    ? { companyId: snapshot.companyId, userId: snapshot.userId }
    : liveContext;
  if (snapshot && snapshot.generation !== persistenceGeneration) return false;
  const setSessionId = store.setSessionId;
  if (messages.length === 0) return false;

  const fingerprint = snapshotFingerprint(sessionId, messages);
  if (fingerprint === lastSavedFingerprint) return true;

  // Append-only persistence (Phase-0, count-based): INSERT only the tail
  // beyond the persisted prefix, and only when that prefix is unchanged
  // (fingerprint match). Edits/regenerations of older messages change the
  // prefix fingerprint → full replace, so nothing is ever lost.
  const canAppend =
    !!sessionId &&
    lastSavedCount !== null &&
    lastSavedCount > 0 &&
    messages.length > lastSavedCount &&
    snapshotFingerprint(sessionId, messages.slice(0, lastSavedCount)) === lastSavedPrefixFingerprint;
  const saveMessages = canAppend ? messages.slice(lastSavedCount as number) : messages;
  const appendOnly = canAppend;

  const title = deriveTitle(saveMessages);

  const res = await aiApi.saveSession({
    companyId: ctx.companyId,
    userId: ctx.userId,
    sessionId,
    title,
    messages: saveMessages,
    appendOnly,
  });
  if (!res.success) {
    // Surface instead of swallowing: an autosave that silently fails loses
    // the whole conversation on close with no hint why the history is empty.
    console.error('[ai/persistence] session save failed:', res.error);
    return false;
  }
  if (res.data?.sessionId) {
    if (snapshot && snapshot.generation !== persistenceGeneration) return false;
    // Stamp the id ONLY if the store still holds the conversation we saved.
    // handleNewChat/handleSelectSession fire-and-forget a save and switch
    // immediately; stamping afterwards would attach the OLD session id to the
    // NEW conversation, and the next save would then DELETE the old session's
    // messages and overwrite its row — sessions silently merging/dying.
    if (useAiStore.getState().sessionId === sessionId) {
      setSessionId(res.data.sessionId);
      // Track the persisted prefix for count-based appends next time.
      lastSavedCount = messages.length;
      lastSavedPrefixFingerprint = snapshotFingerprint(res.data.sessionId, messages);
    }
    sessionId = res.data.sessionId;
  }
  lastSavedFingerprint = snapshotFingerprint(sessionId, messages);
  return true;
}

function invalidatePendingSaves(): void {
  persistenceGeneration++;
  pendingSnapshot = null;
  saveRequestedWhileInFlight = false;
  lastSavedFingerprint = null;
  lastSavedCount = null;
  lastSavedPrefixFingerprint = null;
  saveInFlight = null;
}

export const aiPersistence = {
  /**
   * Persist the current conversation (create or replace). Fire-and-forget
   * safe: snapshots the store synchronously, skips when unchanged, and
   * serializes overlapping calls (one in flight + one queued) so a slow save
   * is never duplicated but fresh data is never dropped either.
   * Returns false when the save failed (the caller may surface a warning).
   */
  async saveCurrentSession(): Promise<boolean> {
    // Snapshot SYNCHRONOUSLY — a session switch (reset/load) between this
    // call and the actual save must not change what gets persisted.
    const store = useAiStore.getState();
    const ctx = currentContext();
    if (!ctx) return false;
    pendingSnapshot = {
      messages: store.messages,
      sessionId: store.sessionId,
      companyId: ctx.companyId,
      userId: ctx.userId,
      generation: persistenceGeneration,
    };
    if (saveInFlight) {
      saveRequestedWhileInFlight = true;
      return saveInFlight;
    }
    const runGeneration = persistenceGeneration;
    const run = (async (): Promise<boolean> => {
      let ok = true;
      try {
        const first = pendingSnapshot;
        pendingSnapshot = null;
        ok = (await runSave(first ?? undefined)) && ok;
        // A newer state arrived while saving → persist it too (once).
        while (saveRequestedWhileInFlight) {
          saveRequestedWhileInFlight = false;
          const next = pendingSnapshot;
          pendingSnapshot = null;
          ok = (await runSave(next ?? undefined)) && ok;
        }
        return ok;
      } finally {
        if (runGeneration === persistenceGeneration) saveInFlight = null;
      }
    })();
    saveInFlight = run;
    return run;
  },

  dispose(): void {
    invalidatePendingSaves();
  },

  async listSessions(): Promise<AiChatSessionSummary[]> {
    const ctx = currentContext();
    if (!ctx) return [];
    const res = await aiApi.listSessions(ctx.companyId, ctx.userId);
    return res.success && res.data ? res.data : [];
  },

  /** Load a saved session into the store. The engine is reset by the caller. */
  async loadSession(sessionId: string): Promise<boolean> {
    const ctx = currentContext();
    if (!ctx) return false;
    const res = await aiApi.getSessionMessages(ctx.companyId, sessionId);
    if (!res.success || !res.data) return false;
    invalidatePendingSaves();
    useAiStore.getState().loadSession(sessionId, normalizeLoadedMessages(res.data));
    // Different conversation in the store now — the saved fingerprint (if any)
    // belongs to the previous one. The loaded set IS the persisted prefix,
    // so count-based appends can safely continue from here.
    lastSavedFingerprint = snapshotFingerprint(sessionId, useAiStore.getState().messages);
    lastSavedCount = useAiStore.getState().messages.length;
    lastSavedPrefixFingerprint = lastSavedFingerprint;
    return true;
  },

  /**
   * Rename a session — title-only UPDATE. The previous implementation saved
   * the CURRENTLY OPEN conversation under the renamed session's id, silently
   * destroying that session's messages.
   */
  async renameSession(sessionId: string, newTitle: string): Promise<boolean> {
    const ctx = currentContext();
    if (!ctx) return false;
    const res = await aiApi.renameSession({
      sessionId,
      title: newTitle,
      companyId: ctx.companyId,
      userId: ctx.userId,
    });
    return res.success;
  },

  async deleteSession(sessionId: string): Promise<boolean> {
    const ctx = currentContext();
    if (!ctx) return false;
    invalidatePendingSaves();
    const res = await aiApi.deleteSession(ctx.companyId, ctx.userId, sessionId);
    return res.success;
  },
};

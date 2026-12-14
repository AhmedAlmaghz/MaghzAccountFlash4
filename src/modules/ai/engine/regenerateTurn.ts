/**
 * regenerateTurn — "regenerate the last assistant reply" (Phase-13
 * extraction from chatEngine.regenerate).
 *
 * Removes the previous user/assistant pair from BOTH the UI transcript
 * and the LLM history, then re-sends the same user text as a fresh
 * turn. (The old UI-only path called send() directly, duplicating the
 * user bubble in the transcript AND doubling the turn inside the
 * context window — every click added another copy and confused the
 * model. The old assistant reply is dropped too, never kept alongside
 * its replacement.)
 *
 * The two scans are pure helpers (`findLastUserTextIndex`,
 * `historyCutLength`); the orchestration arrives via deps so the flow
 * is unit-testable without the engine singleton.
 */

interface RoleKindMessage {
  role: string;
  kind: string;
  content?: unknown;
}

interface RoleMessage {
  role: string;
}

/** Index of the last user *text* turn in the UI transcript, or -1. */
export function findLastUserTextIndex(
  messages: ReadonlyArray<RoleKindMessage>,
): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user' && m.kind === 'text') return i;
  }
  return -1;
}

/**
 * Length the LLM history should be cut to: drop the last user turn and
 * everything after it, preserving the system prompt at index 0. When
 * no user turn exists the history is kept whole.
 */
export function historyCutLength(history: ReadonlyArray<RoleMessage>): number {
  let cutAt = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]?.role === 'user') {
      cutAt = i;
      break;
    }
  }
  if (cutAt > 0) return cutAt;
  if (cutAt === 0) return history[0]?.role === 'system' ? 1 : 0;
  return history.length;
}

export interface RegenerateDeps {
  isProcessing: () => boolean;
  hasPendingWrites: () => boolean;
  messages: () => ReadonlyArray<RoleKindMessage>;
  truncateMessages: (fromIndex: number) => void;
  history: () => ReadonlyArray<RoleMessage>;
  /** Engine replaces its history with history.slice(0, len). */
  setHistoryLength: (len: number) => void;
  send: (text: string) => Promise<void>;
}

/**
 * Regenerate the last turn. Returns true when a fresh send was issued;
 * false for the no-op paths (busy, pending writes, no user text turn,
 * blank text) — identical guards to the original engine method.
 */
export async function regenerateLastTurn(deps: RegenerateDeps): Promise<boolean> {
  if (deps.isProcessing() || deps.hasPendingWrites()) return false;
  const messages = deps.messages();
  const lastUserIdx = findLastUserTextIndex(messages);
  if (lastUserIdx < 0) return false;
  const text = String(messages[lastUserIdx]?.content ?? '');
  if (!text.trim()) return false;
  // Drop the user turn and everything after it (its assistant reply,
  // cards, follow-ups) from the transcript…
  deps.truncateMessages(lastUserIdx);
  // …and the matching tail from the LLM history (system prompt at [0]
  // is preserved; drop trailing user/assistant/tool turns).
  deps.setHistoryLength(historyCutLength(deps.history()));
  await deps.send(text);
  return true;
}

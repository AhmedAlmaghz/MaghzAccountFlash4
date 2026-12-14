/**
 * sessionRestore — saved-session restore orchestration (Phase-16
 * extraction from chatEngine.restoreHistorySync +
 * hydrateLedgerBatches).
 *
 * Rebuilds the task ledger from persisted messages, installs a fresh
 * system prompt (recent user text seeds sticky trigger skills),
 * rebuilds LLM history via the pure `buildRestoredTurns`, bounds it,
 * pins the tenant scope, hydrates batch outcomes from the DB
 * (concurrently, capped, best-effort — executed items enter the
 * duplicate guard, failed items stay re-creatable), then refreshes
 * history[0] with pinned memory + fresh live context under deadline
 * and epoch guards. The turn sequence itself stays in
 * `./historyRestore` (pure); this unit owns the async IO around it.
 *
 * Epoch semantics are preserved exactly: the restore epoch is sampled
 * after the synchronous install, checked after the hydration await
 * and again after the memory/live await — a reset in between aborts
 * the late mutations.
 */
import { buildSystemPrompt, type LiveCompanyContext } from './systemPrompt';
import { buildRestoredTurns } from './historyRestore';
import { compactHistory, HISTORY_KEEP_MESSAGES } from './contextWindow';
import { deadlineOr } from './deadline';
import { getBatch } from '../api/batch';
import { completedKeysOf } from './batchQueue';
import type { TaskLedger } from './taskLedger';
import type { ChatMessage, LlmMessage, ToolDefinition } from '../types';
import type { Skill } from '../skills/types';

export interface SessionRestoreDeps {
  companyId: string;
  userId: string;
  /** Current recovery generation (fresh read at every check). */
  epoch: () => number;
  ledger: TaskLedger;
  getVisibleTools: () => ToolDefinition[];
  activeSkillsForMessage: (text: string) => Skill[];
  /** Cached live context, already fallback-applied by the engine. */
  peekLiveContext: () => LiveCompanyContext;
  fetchLiveContext: () => Promise<LiveCompanyContext>;
  loadMemoryBlock: () => Promise<string | null>;
  getHistory: () => LlmMessage[];
  setHistory: (h: LlmMessage[]) => void;
  setScopedCompanyId: (id: string | null) => void;
}

/**
 * Recent user text (last 3 user text turns) used to seed sticky
 * trigger skills — the full recent history, not just the last
 * message, so a bare "استمر" keeps its domain skill.
 */
export function aggregateRecentUserText(messages: ChatMessage[]): string {
  return messages
    .filter((m) => m && m.role === 'user' && m.kind === 'text')
    .slice(-3)
    .map((m) => String(m.content || ''))
    .join(' ');
}

/** Batch ids referenced by persisted enqueue_batch cards (non-empty). */
export function collectPersistedBatchIds(
  messages: ReadonlyArray<ChatMessage | null | undefined>,
): string[] {
  return (messages ?? [])
    .map((m) => (m?.toolCall?.toolName === 'ai.enqueue_batch' ? m.toolCall.batchId : undefined))
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * Hydrate the ledger from persisted batch cards: fetch each batch's
 * detail concurrently (cap 10, best-effort per batch) and record its
 * outcome — completed keys enter the duplicate guard, failures stay
 * re-creatable. Memory is additive — a failed read never blocks the
 * restore.
 */
export async function hydrateLedgerBatches(
  deps: Pick<SessionRestoreDeps, 'companyId' | 'userId' | 'ledger'>,
  batchIds: string[],
): Promise<void> {
  await Promise.all(
    batchIds.slice(0, 10).map(async (batchId) => {
      try {
        const got = await getBatch(batchId, { companyId: deps.companyId, userId: deps.userId });
        if (got.success && got.data) {
          deps.ledger.recordFromBatchDetail(got.data);
          deps.ledger.registerCompletedKeys(completedKeysOf(got.data));
        }
      } catch { /* memory is additive — never block restore */ }
    }),
  );
}

/**
 * Rebuild internal LLM history from the persisted ChatMessage[] so the
 * model has full conversation context when a saved session is resumed.
 * The LLM must see the SAME history the user saw — including
 * tool_calls + tool_results and attachment extractions — otherwise
 * the next "استمر" has no memory of what was done.
 */
export async function restoreSessionHistory(
  deps: SessionRestoreDeps,
  inputMessages: ChatMessage[],
): Promise<void> {
  const messages = inputMessages ?? [];

  // Task ledger: rebuilt from the saved session messages BEFORE the
  // prompt is built — full requests inject immediately, batch details
  // hydrate from the DB below (the assistant must not forget the task
  // after reopening the session).
  deps.ledger.clear();
  deps.ledger.rebuildFromMessages(messages);

  // Fresh system prompt first (company, currency, date, user info,
  // tools, active skills), seeded by the recent user history.
  const tools = deps.getVisibleTools();
  const activeSkills = deps.activeSkillsForMessage(aggregateRecentUserText(inputMessages));
  const liveContext = deps.peekLiveContext();

  const history: LlmMessage[] = [
    {
      role: 'system',
      content: buildSystemPrompt({
        tools,
        activeSkills,
        liveContext,
        ledgerBlock: deps.ledger.render(),
      }),
    },
  ];
  history.push(...buildRestoredTurns(messages));
  // Bound stored history on restore too (long persisted sessions).
  deps.setHistory(compactHistory(history, HISTORY_KEEP_MESSAGES));
  // The restored history belongs to the active company (persistence
  // already scoped the load) — pin it so the tenant guard does not
  // wipe it on the next send.
  deps.setScopedCompanyId(deps.companyId || null);

  const persistedBatchIds = collectPersistedBatchIds(messages);
  const restoreEpoch = deps.epoch();
  if (persistedBatchIds.length > 0) {
    await hydrateLedgerBatches(deps, persistedBatchIds);
    if (restoreEpoch !== deps.epoch()) return;
  }

  // Restore must inject pinned memory + fresh live context too, not
  // rely on the next send() to rebuild history[0]. Deadline-guarded.
  const [memoryBlock, restoredLiveContext] = await Promise.all([
    deadlineOr(deps.loadMemoryBlock(), 3000, null, 'restore-memory').catch(() => null),
    deadlineOr(deps.fetchLiveContext(), 3000, deps.peekLiveContext(), 'restore-live')
      .catch(() => deps.peekLiveContext()),
  ]);
  if (restoreEpoch !== deps.epoch()) return;
  const current = deps.getHistory();
  if (current.length > 0 && current[0]?.role === 'system') {
    current[0] = {
      ...current[0],
      content: buildSystemPrompt({
        tools,
        activeSkills,
        liveContext: restoredLiveContext,
        ledgerBlock: deps.ledger.render(),
        memoryBlock,
      }),
    };
  }
}

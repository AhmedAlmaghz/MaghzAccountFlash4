/**
 * sendTurn — one user turn's preamble + loop hand-off (Phase-14
 * extraction from chatEngine.send).
 *
 * Owns the whole pre-loop orchestration behind callback deps:
 * pending-write protocol guard, tenant scope + stored-history
 * compaction, optimistic user bubble, dialect normalization, the A1
 * parallel preamble (live context + memory + entity resolution under
 * one shared deadline), system-prompt install, input guard rendering,
 * deterministic send-context assembly, cycle-state reset, and the
 * runLoop hand-off — with the original epoch guards and try/finally
 * processing-flag semantics preserved verbatim.
 *
 * History access always goes through deps.getHistory() fetched fresh
 * per segment (never a reference cached across an await): a
 * reset/recoverStuck during the preamble or the guard swaps
 * `this.history` for a new array, and late pushes must land in the
 * CURRENT array exactly as they did when the code lived in the engine.
 * Pure helpers (dialect, planner, send-context assembly, user-parts
 * shaping) are imported directly and stay mockable at their modules.
 */
import { buildSystemPrompt, type LiveCompanyContext } from './systemPrompt';
import { assembleSendContext } from './sendContext';
import { compactHistory, HISTORY_KEEP_MESSAGES } from './contextWindow';
import { deadlineOr } from './deadline';
import { expandDialectText } from './dialectMap';
import { needsEntityResolution } from '../entityResolver';
import { planRequest, type PlannedRequest } from './requestPlanner';
import type { ResolvedEntity } from './entityService';
import { buildUserParts, trimAttachmentsToBudget } from './llmParts';
import { resolveResponseLanguage, renderLanguageContract, type ResponseLanguageCode } from './languagePolicy';
import { getNotice } from './noticeStrings';
import { runJevPreamble } from '../jev/jevPreamble';
import type { JevRouteAnswer } from '../jev/jevToolRouter';
import { traceSend } from './sendTrace';
import type { PreparedAttachment } from '../attachments/attachmentTypes';
import type { ChatMessage, LlmMessage, ToolDefinition } from '../types';
import type { Skill } from '../skills/types';

/**
 * Budget for the pre-LLM preamble (live settings read + entity
 * resolution). These awaits run BEFORE the first provider byte and own
 * NO timeout of their own — a wedged settings/DB read would spin the
 * "thinking" indicator forever with zero chunks and zero errors. On
 * expiry the send proceeds degraded (raw text, default context)
 * instead of hanging. (Moved here from chatEngine with the extraction;
 * send was its only consumer.)
 */
const PRE_LLM_DEADLINE_MS = 30_000;

export interface SendTurnDeps {
  companyId: string;
  userId: string;
  ensureToolsRegistered: () => void;
  isProcessing: () => boolean;
  hasPendingWrites: () => boolean;
  /** Tenant guard — may bump the epoch on a company switch. */
  ensureCompanyScope: () => void;
  /** Current recovery generation (fresh read at every check). */
  epoch: () => number;
  touchProgress: () => void;
  setProcessing: (v: boolean) => void;
  addMessage: (msg: Omit<ChatMessage, 'id' | 'createdAt'>) => string;
  getHistory: () => LlmMessage[];
  setHistory: (h: LlmMessage[]) => void;
  getVisibleTools: () => ToolDefinition[];
  activeSkillsForMessage: (text: string) => Skill[];
  recordRequest: (text: string) => void;
  renderLedger: () => string | null;
  fetchLiveContext: () => Promise<LiveCompanyContext>;
  loadMemoryBlock: () => Promise<string | null>;
  resolveEntities: (requests: PlannedRequest['entityRequests']) => Promise<ResolvedEntity[]>;
  /**
   * Per-cycle state reset (iteration counter, write bookkeeping, usage,
   * session budget refresh, planner write-tool advertisement) — the
   * engine owns the fields, so the reset itself stays engine-side.
   */
  resetCycleState: (args: { tokenBudget: number | null; plannedWriteTool: string | null }) => void;
  runLoop: () => Promise<void>;
  /**
   * Phase-42 unified preamble hand-off. `initialPostRequested` is the
   * deterministic regex stamp computed engine-side from the RAW text;
   * when it missed, the preamble's semantic post answer may still set
   * the stamp via `setPostRequested`, and its routing answer is parked
   * via `storePreambleRoute` for the first cycle's router. All optional:
   * absent deps simply skip those two distributions (guard still runs).
   */
  initialPostRequested?: boolean;
  setPostRequested?: (postRequested: boolean) => void;
  storePreambleRoute?: (route: JevRouteAnswer | null) => void;
  /** UI language getter (`'ar' | 'en'`) — used for UI labels & fallback reply language. */
  getUiLanguage?: () => string;
  /** Publish resolved turn response language to engine ctx / notices. */
  setResponseLanguage?: (lang: ResponseLanguageCode) => void;
}

/**
 * Start or resume a conversation with user text plus optional file
 * attachments. Attachment binaries ride the wire ONCE (latest turn
 * only — see pruneMediaForWire); their metadata + extracted text
 * persist with the message so history stays meaningful after the
 * binary expires.
 */
export async function runSendTurn(
  deps: SendTurnDeps,
  text: string,
  attachments: PreparedAttachment[] = [],
): Promise<void> {
  deps.ensureToolsRegistered();

  if (deps.isProcessing()) return;

  const uiLanguage = deps.getUiLanguage?.() ?? 'ar';
  const responseLanguage = resolveResponseLanguage(text, deps.getHistory(), uiLanguage);
  deps.setResponseLanguage?.(responseLanguage);

  // Unresolved write-confirmation cards must be answered BEFORE a new
  // user turn (wire protocol integrity).
  if (deps.hasPendingWrites()) {
    deps.addMessage({
      role: 'assistant',
      kind: 'error',
      content: getNotice('pendingWrites', responseLanguage),
    });
    return;
  }

  // Tenant guard: a company switch since the last send discards the old
  // tenant's LLM history before anything reads it.
  deps.ensureCompanyScope();
  // Stored-history compaction: the wire window always bounded requests,
  // but history itself grew forever and every iteration re-sliced it.
  // Trim storage to the recent tail here (the pending-write guard above
  // guarantees no dangling tool_call pair can be cut).
  deps.setHistory(compactHistory(deps.getHistory(), HISTORY_KEEP_MESSAGES));
  const sendEpoch = deps.epoch();

  try {
    // setProcessing(true) lives INSIDE try — previously it ran before
    // try, so a throw from trimAttachmentsToBudget/addMessage skipped
    // the finally and left isProcessing=true FOREVER (dead chat).
    deps.setProcessing(true);
    deps.touchProgress();
    traceSend('press-received');

    // Optimistic UI: the user's bubble appears INSTANTLY, before the
    // (deadline-guarded but still slow on weak transports) preamble.
    const trimmedAttachments = trimAttachmentsToBudget(attachments);
    deps.addMessage({
      role: 'user',
      kind: 'text',
      content: text,
      ...(trimmedAttachments.length > 0
        ? { attachments: trimmedAttachments.map((a) => a.meta) }
        : {}),
    });
    traceSend('user-stored');

    // Always (re)build the system prompt so trigger-based skills match
    // the latest user message. The system message lives at index 0 of
    // history and is reused on every API call.
    const tools = deps.getVisibleTools();
    const activeSkills = deps.activeSkillsForMessage(text);
    traceSend('prefix-sync-done');
    // Record the request before building the prompt so its full text
    // shows in the task ledger from the first cycle — the raw user
    // text is the reference (not the normalized form).
    deps.recordRequest(text);

    // Dialect expansion ONLY for Arabic turns — never rewrite French/Spanish/
    // English commands through Arabic vocabulary replacement.
    let userText = text;
    let dialectChanged: string[] = [];
    if (responseLanguage === 'ar') {
      try {
        const expanded = expandDialectText(text);
        userText = expanded.text;
        dialectChanged = expanded.changed;
      } catch {
        // Dialect expansion is best-effort — never block the message
      }
    }

    // Filler follow-ups ("استمر"، "شكراً") skip resolution entirely.
    // Fail-open to true when the import is stubbed (unit-test mocks).
    let wantsSearch = true;
    try {
      wantsSearch = needsEntityResolution(userText);
    } catch {
      wantsSearch = true;
    }

    // A1 parallel preamble: live context + memory + entity resolution
    // race ONE shared ceiling instead of three sequential 30s ceilings
    // (90s worst case before the first provider byte). All three are
    // independent — the only ordering that matters is recordRequest
    // above (sync, done).
    const liveP = deadlineOr(deps.fetchLiveContext(), PRE_LLM_DEADLINE_MS, {}, 'live-context');
    // Proven facts: a corrupt store means "no facts", never a hang.
    const memoryP = deadlineOr(deps.loadMemoryBlock(), PRE_LLM_DEADLINE_MS, null, 'memory')
      .catch(() => null);
    const planned = planRequest(userText);
    // Giant task lists (>2000 chars) are handled by the batch flow via
    // search tools — pre-resolving their blob wastes fetches and
    // produced bogus "missing" verdicts.
    const entitiesP = wantsSearch && userText.length <= 2000
      ? deadlineOr(
        deps.resolveEntities(planned.entityRequests),
        PRE_LLM_DEADLINE_MS,
        null,
        'entities',
      )
      : Promise.resolve(null);
    // Phase-42 unified JEV preamble: guard + router intent + semantic
    // posting intent in ONE call, started here so it overlaps the rest
    // of the preamble instead of serializing after it. The deterministic
    // post stamp (engine-side, from the raw text) skips the post
    // questions when it already fired.
    const preambleP = runJevPreamble(deps.companyId, userText, {
      guard: true,
      router: true,
      postIntent: deps.initialPostRequested !== true,
    }).catch(() => null);
    deps.touchProgress();
    const [liveContext, memoryBlock, resolved, preamble] = await Promise.all([liveP, memoryP, entitiesP, preambleP]);
    // reset/recoverStuck/ensureCompanyScope during the preamble
    // invalidates this send: never write a late system prompt/user turn
    // into new state.
    if (sendEpoch !== deps.epoch()) return;
    // Distribute the unified preamble (post-epoch-check only: an aborted
    // send must never stamp or park answers into the newer cycle).
    if (preamble?.post && deps.initialPostRequested !== true) {
      deps.setPostRequested?.(preamble.post.postRequested);
    }
    deps.storePreambleRoute?.(preamble?.route ?? null);
    deps.touchProgress();
    if (wantsSearch && !resolved) {
      console.warn('[ai] entity resolution timed out — proceeding with raw text');
    }
    const systemContent = buildSystemPrompt({
      tools,
      activeSkills,
      liveContext,
      ledgerBlock: deps.renderLedger(),
      memoryBlock,
      responseLanguage,
      uiLanguage,
    });
    traceSend('context-ready');

    // Ensure history is a clean array — a previous crash may have left
    // undefined holes (e.g. sparse array) that would throw on `m.role`.
    const history = (deps.getHistory() || []).filter(
      (m): m is LlmMessage => !!m && typeof (m as LlmMessage).role === 'string',
    );
    if (history.length === 0) {
      history.push({ role: 'system', content: systemContent });
    } else if (history[0]?.role === 'system') {
      // Update the system message in place so trigger skills reflect
      // the current user message (skills content is large; mutating in
      // place avoids duplicating blocks across turns).
      history[0] = { ...history[0], content: systemContent };
    } else {
      history.unshift({ role: 'system', content: systemContent });
    }
    deps.setHistory(history);

    // ── Guard + unified entity block ────────────────────────────────
    // The guard OUTCOME is rendered only after the parallel preamble
    // (security, not search): a block ends the turn before the model
    // ever sees the resolved IDs. The unified preamble call itself ran
    // alongside resolution above; here we only render its verdict.
    // IDs ride in the assembled block, the text stays.
    try {
      // Guard outcome comes from the unified preamble started above
      // (Phase-42); null = feature off / no answer = pass, exactly as
      // the standalone runInputGuard degraded before.
      const guard = preamble?.guard ?? null;
      if (guard?.action === 'block') {
        const blockMsg: Record<string, string> = {
          ar: '⛔ تم حظر الرسالة تلقائياً: تحتوي على محاولة توجيه للنظام أو بيانات حساسة. أعد صياغتها بدون تعليمات للنظام.',
          en: '⛔ Message blocked automatically: it contains system-directed instructions or sensitive data. Please rephrase without instructions aimed at the system.',
          fr: '⛔ Message bloqué automatiquement : il contient des instructions visant le système ou des données sensibles. Reformulez sans instructions pour le système.',
          es: '⛔ Mensaje bloqueado automáticamente: contiene instrucciones dirigidas al sistema o datos sensibles. Reformúlalo sin instrucciones para el sistema.',
        };
        deps.addMessage({
          role: 'assistant',
          kind: 'error',
          content: blockMsg[responseLanguage] ?? blockMsg.en,
        });
        deps.setProcessing(false);
        traceSend('cycle-end');
        return;
      }
      if (guard?.action === 'review') {
        // Advisory — keep user-language notice concise
        const reviewNotice = responseLanguage === 'ar'
          ? `⚠️ تنبيه حراسة: يحتوي النص على محتوى قد يكون توجيهاً للنظام (injection ${guard.injectionScore.toFixed(2)}) — سيتعامل معه الوكيل بحذر.`
          : `⚠️ Security note: this text looks like it may contain system-directed instructions (score ${guard.injectionScore.toFixed(2)}) — proceeding with caution.`;
        deps.addMessage({ role: 'assistant', kind: 'text', content: reviewNotice });
      }
    } catch { /* guard best-effort */ }

    // Deterministic send context: entity block + planner slots +
    // missing-field directive. The model turn rides history (Phase-0
    // P0-1); the correction bubble is UI-only.
    const assembled = assembleSendContext({ wantsSearch, resolved, planned, dialectChangedCount: dialectChanged.length });
    traceSend('entities-done');

    // Append the user turn to the LLM history (UI bubble stored
    // optimistically above). Fresh getHistory() after the guard await:
    // a reset during the guard swaps the array, and the push must land
    // in the CURRENT one — exactly as the engine-resident code did.
    // ONE user turn per send (no consecutive user messages, no raw UUID
    // assistant bubbles). Model-only deterministic context + the turn's
    // language contract ride inside a fenced <system_context> tail that
    // routers/skills strip via stripSystemContext().
    const userParts = buildUserParts(userText, trimmedAttachments);
    const systemTail = [assembled.modelContext, renderLanguageContract(responseLanguage, uiLanguage)]
      .filter(Boolean)
      .join('\n\n');
    const fencedTail = `\n\n<system_context>\n${systemTail}\n</system_context>`;
    const combinedUserContent =
      typeof userParts === 'string'
        ? userParts + fencedTail
        : [...userParts, { type: 'text' as const, text: fencedTail }];
    deps.getHistory().push({ role: 'user', content: combinedUserContent });

    deps.resetCycleState({
      tokenBudget: liveContext.tokenBudget ?? null,
      plannedWriteTool: planned.writeTool,
    });

    await deps.runLoop();
  } catch (e) {
    if (sendEpoch !== deps.epoch()) return;
    const errorText = e instanceof Error ? e.message : String(e);
    deps.addMessage({ role: 'assistant', kind: 'error', content: errorText });
  } finally {
    traceSend('cycle-end');
    // Epoch guard: an abandoned send finishing late must not clear the
    // processing flag of a NEWER live send (recoverStuck already
    // cleared it for this epoch when it bumped the counter).
    if (sendEpoch === deps.epoch()) deps.setProcessing(false);
  }
}

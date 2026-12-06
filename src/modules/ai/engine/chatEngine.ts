import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { aiApi } from '../api';
import { aiPersistence } from '../api/persistence';
import { useAiStore } from '../store';
import { getVisibleTools, toLlmTools } from '../tools/registry';
import { ensureToolsRegistered } from '../tools/index';
import { discoveredToolNamesFromResult } from '../tools/navigationTools';
import { routeToolsForCycle } from './toolRouter';
import { jevRouteToolsForCycle } from '../jev/jevToolRouter';
import { recordJevMetric, recordJevRoute, estimateJevCost } from '../jev/jevMetrics';
import { jevGuardCheck } from '../jev/jevGuard';
import { checkJevPostingTool, isPostingGuardBlocked, postingBadge } from '../jev/jevPostingGuard';
import { ensureSkillsRegistered, selectActiveSkills } from '../skills';
import { buildSystemPrompt, type LiveCompanyContext } from './systemPrompt';
import { executeToolCall, resolveTool } from './toolExecutor';
import { isBatchActive, isAnyBatchActive, runBatch, batchProgressLine } from './batchRunner';
import { buildUserParts, llmTextOf, pruneMediaForWire, trimAttachmentsToBudget, untrustedDataBlock } from './llmParts';
import { windowHistory, compactHistory, HISTORY_KEEP_MESSAGES } from './contextWindow';
import { TaskLedger } from './taskLedger';
import { summarizeBatchOutcomeForModel, batchItemLabel, completedKeysOf, buildIdempotencyKey } from './batchQueue';
import { getBatch } from '../api/batch';
import { planBatchResume } from './batchQueue';
import type { JobBatchDetail } from '../api/batchTypes';
import type { PreparedAttachment } from '../attachments/attachmentTypes';
import { classifyToolError, renderErrorGuidance } from './errorTaxonomy';
import { attachmentContextBlock } from './llmParts';
import { resolveArgsForCard } from './cardResolvers';
import { DOC_ANY_RE, NOUN_EN, claimsBusinessAction, claimsGlobalCompletion, extractClaimedEntities } from './claims';
import { compactToolResultForLlm, summarizeResult } from './resultCards';
import { loadMemoryBlock } from '../tools/memoryTools';
import { addUsage, checkBudget, emptyUsage, estimatedRawUsage, formatUsage, type TokenUsage } from './usageMeter';
import { expandDialectText } from './dialectMap';
import { clearAttachmentBlobs } from '../attachments/attachmentBlobs';
import { registerAiSessionDisposer } from './sessionBoundary';
import { needsEntityResolution } from '../entityResolver';
import { planRequest, renderPlannedSlots } from './requestPlanner';
import { resolveEntities, renderEntityBlock } from './entityService';
import { getInvoiceTaxConfig } from '../tools/writeTools/shared';
import type { ChatMessage, LlmCompletionData, LlmMessage, LlmStreamChunk, LlmTool, PendingToolCall, ToolContext } from '../types';
import type { Skill } from '../skills/types';
import {
  MAX_COMPLETION_TOKENS,
  STREAM_TOTAL_TIMEOUT_MS,
  reconstructResponseFromChunks,
  type ProviderResponse,
  type StreamOutcome,
} from './streaming';
export {
  MAX_COMPLETION_TOKENS,
  STREAM_TOTAL_TIMEOUT_MS,
  reconstructResponseFromChunks,
  type ProviderResponse,
  type StreamOutcome,
} from './streaming';
import { MAX_ITERATIONS, isTransientProviderError } from './runLoop';
export { MAX_ITERATIONS, isTransientProviderError } from './runLoop';

// Room for: searches → write confirmation → resume → up to 2 anti-fabrication
// correction cycles (value lives in ./runLoop).

/**
 * Budget for the pre-LLM preamble (live settings read + entity resolution).
 * These awaits run BEFORE the first provider byte and own NO timeout of
 * their own — a wedged settings/DB read would spin the "thinking" indicator
 * forever with zero chunks and zero errors. On expiry the send proceeds
 * degraded (raw text, default context) instead of hanging.
 */
const PRE_LLM_DEADLINE_MS = 30_000;

/**
 * A1 outer bound for the per-cycle JEV tool router. The sync keyword
 * fallback costs ~0ms, so 8s is generous: any healthy JEV answer (cached
 * ~0ms, network ~0.15-2.5s) lands far below it; only a wedged DB read hits
 * the ceiling, and then the fallback serves instantly.
 */
const ROUTER_DEADLINE_MS = 8_000;

/**
 * Backoff before the single transient-provider retry (429/503/529/lost
 * stream). Long enough for quota windows to ease and overload to drain,
 * short enough that the user does not stare at a frozen chat.
 */
const TRANSIENT_RETRY_DELAY_MS = 15_000;
// deadlineOr lives in ./deadline, stripImitationToolBlocks in ./claims
// (D-phase decomposition); re-exported so existing importers keep working.
import { deadlineOr } from './deadline';
import { stripImitationToolBlocks } from './claims';
export { deadlineOr } from './deadline';
export { stripImitationToolBlocks } from './claims';

let engineInstance: ChatEngine | null = null;

// Anti-fabrication claim detection lives in ./claims (D1-light extraction);
// re-exported here so existing importers keep working untouched.
export { claimsBusinessAction, claimsGlobalCompletion, extractClaimedEntities };

export function getChatEngine(): ChatEngine {
  if (!engineInstance) {
    engineInstance = new ChatEngine();
    registerAiSessionDisposer(() => engineInstance?.disposeSession());
  }
  return engineInstance;
}

// Send-phase trace lives in ./sendTrace (D-phase decomposition, second
// block); re-exported so existing importers keep working untouched.
import { getSendTrace, traceSend } from './sendTrace';

// Re-exported so existing importers (tests, debug tooling) keep working.
export { getSendTrace, traceSend } from './sendTrace';
import {
  findPendingCall,
  prunePendingCall,
  WRITE_RETRY_LIMIT,
  writeAttemptKey as writeAttemptKeyFn,
  readAttemptKey as readAttemptKeyFn,
} from './confirmations';
export { WRITE_RETRY_LIMIT, findPendingCall, hasExhaustedRetries, prunePendingCall, writeAttemptKey, readAttemptKey } from './confirmations';

/**
 * runLoop stage contracts live in ./streaming (imported above).
 */

/**
 * The core agent loop.
 *
 * send(text) runs a synchronous loop:
 *   1. append user message → LLM history + UI store
 *   2. call ai:complete with full history + visible tools
 *   3. if the LLM returns tool_calls:
 *      - read  → execute immediately, add result to history, continue loop
 *      - write → emit pending confirmation card in UI, STOP loop
 *   4. if write tool confirmed → add result to history, resume loop
 *   5. if final text only → append to UI + history, done
 *
 * LlmMessage[] lives in this class instance, not in the zustand store.
 * Each new conversation (reset) starts fresh history with the system prompt.
 */
class ChatEngine {
  private history: LlmMessage[] = [];
  private pendingWriteCalls: PendingToolCall[] = [];
  private iterationCount = 0;
  private store = useAiStore.getState;
  /** The tenant this engine's history currently belongs to (company-switch guard). */
  private scopedCompanyId: string | null = null;
  /**
   * سجل المهمة الدائم — الطلبات الكاملة + مخرجات الدفعات + الكيانات المنشأة.
   * يعيش خارج نافذة السياق (30 رسالة) ويُحقن في برومبت النظام كل دورة،
   * فلا ينسى المساعد قائمة المهام الأصلية ولا يعيد إنشاء ما أُنشئ.
   */
  private ledger = new TaskLedger();

  /**
   * Anti-fabrication state (per `send()` invocation):
   *  - successfulWritesThisSend: write tools that ACTUALLY executed (post
   *    user approval). A final reply claiming success with zero entries here
   *    is a hallucination and gets corrected, never displayed.
   *  - fabricationRetries: correction cycles used for this send (max 2).
   */
  private successfulWritesThisSend = new Set<string>();
  private fabricationRetries = 0;
  /**
   * Identical-retry guard: a model that keeps re-issing the SAME write call
   * with the SAME arguments after repeated failures (e.g. an API guard
   * rejecting bad input) must not spawn confirmation cards forever — the
   * user approves, it fails, the model retries verbatim, on and on.
   * Key = toolName + stable-stringified args; value = failures so far.
   */
  private failedWriteAttempts = new Map<string, number>();
  // WRITE_RETRY_LIMIT lives in ./confirmations (single source of truth).

  /**
   * Adaptive tool-routing state (per `send()` invocation): names of tools
   * the model actually called that were NOT advertised this cycle. The
   * router re-injects them next iteration so a mis-routed intent degrades
   * to one wasted turn, never a hard failure. RBAC is never bypassed —
   * the router only ever narrows `getVisibleTools()`.
   */
  private extraAdvertisedTools = new Set<string>();

  /**
   * Planner's named write tool for the CURRENT send (Phase-0 wiring):
   * requestPlanner computes it deterministically, but until now nothing
   * read it — the router never learned the intent, so the one tool the
   * turn needs could be sliced off by the 48-cap. routeCycleToolsAsync
   * guarantees it is advertised every cycle of this send.
   */
  private plannedWriteTool: string | null = null;

  /**
   * READ-LOOP GUARD state (per `send()`): key (tool+args) → the write
   * counter at the time of the first identical call. A second identical
   * read with NO successful write in between is a loop — the model gets a
   * nudge instead of a wasted execution. writeCounter increments on every
   * successful write so legitimate re-reads after changed data still run.
   */
  private readCallCache = new Map<string, { sinceWrite: number }>();
  private writeCounter = 0;
  /** عدد عمليات البحث عديمة النتيجة في هذا الطلب (لتحفيز التوقف والسؤال). */
  private zeroResultSearches = 0;

  /**
   * Token metering (B2): every provider round-trip funnels through
   * recordAssistantTurn, which accumulates here. sendUsage resets per send;
   * sessionUsage spans the chat session (reset on new chat / tenant switch).
   * The budget comes from live context (`ai.token_budget_per_session`);
   * budgetWarned fires the 80% notice once per session.
   */
  private sendUsage: TokenUsage = emptyUsage();
  private sessionUsage: TokenUsage = emptyUsage();
  private sessionTokenBudget: number | null = null;
  private budgetWarned = false;

  /** Stable key for a (toolName, args) pair — single source in ./confirmations. */
  private static writeAttemptKey(toolName: string, args: unknown): string {
    return writeAttemptKeyFn(toolName, args);
  }

  private get ctx(): ToolContext {
    const company = useAppStore.getState().activeCompany;
    const user = useAuthStore.getState().user;
    return {
      companyId: company?.id ?? '',
      userId: user?.id ?? '',
      // قراءة فقط: أدوات الدفعات تستعلمه لإسقاط إعادة إنشاء كيان مُنشأ سابقاً.
      ledger: this.ledger,
    };
  }

  /**
   * Token-meter snapshot for UI display (ProcessingStatus reads it on its
   * per-second tick while processing and once on completion — no store
   * round-trip needed; the values only grow during a cycle).
   */
  getUsageSnapshot(): { send: TokenUsage; session: TokenUsage; budget: number | null } {
    return { send: this.sendUsage, session: this.sessionUsage, budget: this.sessionTokenBudget };
  }

  /**
   * PII-free diagnostics snapshot for support (E1): send-phase trace,
   * token counts, and structural counters ONLY — never message contents,
   * names, balances, or keys. Safe to paste into a bug report.
   */
  getDiagnosticsSnapshot(): Record<string, unknown> {
    let toolCallTurns = 0;
    for (const m of this.history) {
      const calls = (m as { tool_calls?: unknown[] }).tool_calls;
      if (m.role === 'assistant' && Array.isArray(calls)) toolCallTurns++;
    }
    return {
      at: new Date().toISOString(),
      phases: getSendTrace().map((e) => e.phase),
      usage: {
        send: this.sendUsage,
        session: this.sessionUsage,
        budget: this.sessionTokenBudget,
      },
      history: {
        turns: this.history.length,
        toolCallTurns,
        pendingWrites: this.pendingWriteCalls.length,
      },
    };
  }

  /**
   * Live financial context for the system prompt (VAT rate + invoice
   * display flags). Cached for LIVE_CONTEXT_TTL_MS — the engine rebuilds
   * the prompt on every send, and a settings round-trip per message would
   * be wasteful; one settings read per minute is plenty fresh.
   */
  private liveContextCache: { at: number; data: LiveCompanyContext } | null = null;
  private static readonly LIVE_CONTEXT_TTL_MS = 60_000;

  private async fetchLiveContext(): Promise<LiveCompanyContext> {
    const { companyId } = this.ctx;
    if (!companyId) return {};
    const now = Date.now();
    if (this.liveContextCache && now - this.liveContextCache.at < ChatEngine.LIVE_CONTEXT_TTL_MS) {
      return this.liveContextCache.data;
    }
    try {
      const tax = await getInvoiceTaxConfig(companyId);
      let countryCode: string | undefined;
      let tokenBudget: number | undefined;
      try {
        const { getDbAdapter } = await import('@/core/database/adapters');
        const adapter = await getDbAdapter();
        const ccRes = await adapter.query<{ key: string; value: string }>(
          `SELECT key, value FROM settings WHERE company_id = $1 AND key IN ('tax.country_code', 'ai.token_budget_per_session')`,
          [companyId],
        );
        if (ccRes.success && ccRes.rows) {
          for (const row of ccRes.rows) {
            if (row.key === 'tax.country_code') {
              const raw = row.value ? String(row.value).trim().toUpperCase() : '';
              if (raw) countryCode = raw;
            } else if (row.key === 'ai.token_budget_per_session') {
              const n = Number(row.value);
              if (Number.isFinite(n) && n > 0) tokenBudget = Math.floor(n);
            }
          }
        }
      } catch {
        /* ignore — the prompt handles an unset country by asking the user;
           an unreadable budget means unlimited */
      }
      const data: LiveCompanyContext = {
        // vatUnset ⇒ settings unreadable: the rate is UNKNOWN, not zero —
        // omit it so the prompt tells the model to ASK the user instead of
        // booking VAT on a guess (the write layer books 0 in that case).
        ...(tax.vatRate > 0 && !tax.vatUnset ? { vatRate: tax.vatRate } : {}),
        vatOnInvoices: tax.showVat,
        ...(countryCode ? { countryCode } : {}),
        ...(tokenBudget ? { tokenBudget } : {}),
      };
      this.liveContextCache = { at: now, data };
      return data;
    } catch {
      return {};
    }
  }

  /**
   * Selects the skills that should be active given the latest user message.
   * Returns always-on skills (regardless of message) + trigger-based skills
   * matching the user text. Filtered by current tool visibility.
   *
   * Harness best practice — sticky triggers: the current turn's text plus
   * the last few user turns keep domain skills alive across "استمر / تابع".
   */
  private activeSkillsForMessage(userText: string): Skill[] {
    ensureSkillsRegistered();
    const recentUserTexts: string[] = [];
    for (let i = this.history.length - 1; i >= 0 && recentUserTexts.length < 3; i--) {
      const m = this.history[i];
      if (!m || m.role !== 'user') continue;
      try {
        const t = llmTextOf(m.content);
        if (t) recentUserTexts.push(t);
      } catch { /* ignore malformed content */ }
    }
    const combined = [...recentUserTexts.reverse(), userText].join(' ');
    return selectActiveSkills({
      userMessage: combined,
      visibleTools: getVisibleTools(),
    });
  }

  /**
   * Start or resume a conversation with user text plus optional file
   * attachments. Attachment binaries ride the wire ONCE (latest turn only —
   * see pruneMediaForWire); their metadata + extracted text persist with the
   * message so history stays meaningful after the binary expires.
   */
  async send(text: string, attachments: PreparedAttachment[] = []): Promise<void> {
    ensureToolsRegistered();
    const store = this.store();

    if (store.isProcessing) return;

    // P0-2 fix: unresolved write-confirmation cards must be answered BEFORE a
    // new user turn. A new turn pushed after a dangling assistant(tool_calls)
    // (no tool result yet) permanently breaks the wire protocol — providers
    // reject "assistant message with tool_calls must be followed by tool
    // messages" on EVERY subsequent request until reset(); on the flatten
    // path the model re-reads "no result yet" and re-issues the same write
    // (duplicate document). Block loudly instead of corrupting the session.
    if (this.pendingWriteCalls.length > 0) {
      store.addMessage({
        role: 'assistant',
        kind: 'error',
        content: 'توجد عمليات بانتظار تأكيدك — وافق أو ارفض بطاقات التأكيد أعلاه قبل إرسال رسالة جديدة.',
      });
      return;
    }

    // Tenant guard: a company switch since the last send discards the old
    // tenant's LLM history before anything reads it.
    this.ensureCompanyScope(this.ctx.companyId);
    // Phase-2 stored-history compaction: the wire window (30) always bounded
    // requests, but `this.history` itself grew forever and every iteration
    // re-sliced it. Trim storage to the recent tail here (pending-write
    // guard above guarantees no dangling tool_call pair can be cut).
    this.history = compactHistory(this.history, HISTORY_KEEP_MESSAGES);
    const sendEpoch = this.recoveryCount;

    try {
      // P1 fix: setProcessing(true) lives INSIDE try — previously it ran
      // before try, so a throw from trimAttachmentsToBudget/addMessage below
      // skipped the finally and left isProcessing=true FOREVER (dead chat).
      store.setProcessing(true);
      this.touchProgress();
      traceSend('press-received');

      // Optimistic UI: the user's bubble appears INSTANTLY, before the
      // (deadline-guarded but still slow on weak transports) settings/entity
      // preamble. Previously the bubble waited behind up to 60s of DB reads —
      // pressing send looked completely dead.
      const trimmedAttachments = trimAttachmentsToBudget(attachments);
      store.addMessage({
        role: 'user',
        kind: 'text',
        content: text,
        ...(trimmedAttachments.length > 0
          ? { attachments: trimmedAttachments.map((a) => a.meta) }
          : {}),
      });
      traceSend('user-stored');

      // Always (re)build the system prompt so trigger-based skills
      // match the latest user message. The system message lives at
      // index 0 of history and is reused on every API call.
      const tools = getVisibleTools();
      const activeSkills = this.activeSkillsForMessage(text);
      traceSend('prefix-sync-done');
      // سجّل الطلب قبل بناء البرومبت ليظهر نصه الكامل في سجل المهمة من أول
      // دورة — النص الخام كما كتبه المستخدم هو المرجع (ليس النص المطبَّع).
      this.ledger.recordRequest(text);

      // Dialect first (sync) — the canonical text feeds the plan, the
      // resolution gate, and the entity pass below.
      let userText = text;
      let correctionMsg: string | null = null;
      let dialectChanged: string[] = [];
      try {
        const expanded = expandDialectText(text);
        userText = expanded.text;
        dialectChanged = expanded.changed;
      } catch {
        // Dialect expansion is best-effort — never block the message
      }

      // Filler follow-ups ("استمر"، "شكراً") skip resolution entirely.
      // Fail-open to true when the import is stubbed (unit-test mocks).
      let wantsSearch = true;
      try {
        wantsSearch = needsEntityResolution(userText);
      } catch {
        wantsSearch = true;
      }

      // A1 parallel preamble: live context + memory + entity resolution race
      // ONE shared ceiling instead of three sequential 30s ceilings (90s
      // worst case before the first provider byte). All three are
      // independent (settings read / memory read / entity reads) — the only
      // ordering that matters is ledger.recordRequest above (sync, done).
      const liveP = deadlineOr(this.fetchLiveContext(), PRE_LLM_DEADLINE_MS, {}, 'live-context');
      // الحقائق المثبتة (C2): مخزن معطوب يعني "بلا حقائق"، لا تعليق أبداً.
      const memoryP = deadlineOr(loadMemoryBlock(this.ctx.companyId), PRE_LLM_DEADLINE_MS, null, 'memory')
        .catch(() => null);
      const planned = planRequest(userText);
      // Giant task lists (>2000 chars) are handled by the batch flow via
      // search tools — pre-resolving their blob wastes fetches and (before
      // the entityService skip guard) produced bogus "missing" verdicts.
      const entitiesP = wantsSearch && userText.length <= 2000
        ? deadlineOr(
          resolveEntities(planned.entityRequests, this.ctx.companyId),
          PRE_LLM_DEADLINE_MS,
          null,
          'entities',
        )
        : Promise.resolve(null);
      this.touchProgress();
      const [liveContext, memoryBlock, resolved] = await Promise.all([liveP, memoryP, entitiesP]);
      // reset/recoverStuck/ensureCompanyScope during the preamble invalidates
      // this send: never write a late system prompt/user turn into new state.
      if (sendEpoch !== this.recoveryCount) return;
      this.touchProgress();
      if (wantsSearch && !resolved) {
        console.warn('[ai] entity resolution timed out — proceeding with raw text');
      }
      const systemContent = buildSystemPrompt({
        tools,
        activeSkills,
        liveContext,
        ledgerBlock: this.ledger.render(),
        memoryBlock,
      });
      traceSend('context-ready');

      // Ensure history is a clean array — a previous crash may have left
      // undefined holes (e.g. sparse array) that would throw on `m.role`.
      this.history = (this.history || []).filter((m): m is LlmMessage => !!m && typeof (m as LlmMessage).role === 'string');
      if (this.history.length === 0) {
        this.history.push({ role: 'system', content: systemContent });
      } else if (this.history[0]?.role === 'system') {
        // Update the system message in place so trigger skills reflect the
        // current user message (skills content is large; mutating in place
        // avoids duplicating blocks across turns).
        this.history[0] = { ...this.history[0], content: systemContent };
      } else {
        this.history.unshift({ role: 'system', content: systemContent });
      }

      // ── Guard + unified entity block ────────────────────────────────
      // The guard runs AFTER the parallel preamble (security, not search):
      // a block ends the turn before the model ever sees the resolved IDs.
      // Resolution itself already finished above (entitiesP); here we only
      // render its authoritative block (rule 52). Resolution NEVER rewrites
      // the user's text — IDs ride in the block, the text stays.
      try {
        const guard = await deadlineOr(
          jevGuardCheck(this.ctx.companyId, userText),
          2000,
          null,
          'jev-guard-input',
        );
        // Guard first — block ends the turn before any DB-backed resolution.
        if (guard?.jevUsed) {
          recordJevMetric({
            at: Date.now(), label: 'guard-input', latencyMs: 120, inputTokens: 180, outputTokens: 0,
            costUsd: estimateJevCost(180), confidence: guard.scores.injection, jevUsed: true,
          });
          if (guard.verdict === 'block') {
            const blockMsg = '⛔ تم حظر الرسالة تلقائياً: تحتوي على محاولة توجيه للنظام أو بيانات حساسة. أعد صياغتها بدون تعليمات للنظام.';
            store.addMessage({ role: 'assistant', kind: 'error', content: blockMsg });
            store.setProcessing(false);
            traceSend('cycle-end');
            return;
          }
          if (guard.verdict === 'review') {
            // Advisory — prepend warning chip, but continue
            store.addMessage({
              role: 'assistant', kind: 'text',
              content: `⚠️ تنبيه حراسة: الرسالة تحتوي على محتوى قد يكون توجيهاً للنظام (injection ${guard.scores.injection.toFixed(2)}). سيتم التعامل معها بحذر.`,
            });
          }
        }
      } catch { /* guard best-effort */ }

      // Render the pre-resolved entity block (resolved in the parallel
      // preamble above — no second DB pass here).
      // Phase-0 P0 fix: this block (and the planner slots below) must reach
      // the MODEL's history — previously they were rendered only as a UI
      // bubble while system-prompt rules 52/55/56 told the model the IDs
      // were "final and binding" in its instructions. The model never saw
      // them on the first turn and had to re-resolve everything itself.
      let entityBlockText: string | null = null;
      if (wantsSearch && resolved && resolved.length > 0) {
        const block = renderEntityBlock(resolved);
        entityBlockText = block;
        if (block) {
          correctionMsg = dialectChanged.length > 0
            ? block.replace(
              '⚡ **حلّ الكيانات تلقائياً:**\n',
              `⚡ **حلّ الكيانات تلقائياً:**\n- **لهجة**: تم توحيد ${dialectChanged.length} مصطلحاً محلياً بالمصطلح النظامي لضمان فهم دقيق\n`,
            )
            : block;
        } else if (dialectChanged.length > 0) {
          correctionMsg = `🔍 **تمت معالجة طلبك تلقائياً:**\n- **لهجة**: تم توحيد ${dialectChanged.length} مصطلحاً محلياً بالمصطلح النظامي لضمان فهم دقيق\n\n_تم تحديث طلبك بالمصطلحات الصحيحة._`;
        }
      } else if (dialectChanged.length > 0) {
        correctionMsg = `🔍 **تمت معالجة طلبك تلقائياً:**\n- **لهجة**: تم توحيد ${dialectChanged.length} مصطلحاً محلياً بالمصطلح النظامي لضمان فهم دقيق\n\n_تم تحديث طلبك بالمصطلحات الصحيحة._`;
      }
      // Planner slots were previously computed then discarded — the model
      // re-parsed numbers from prose and misread multi-line invoices. Append
      // the extracted lines/date/cash hint so the first write uses them.
      const slotsHint = renderPlannedSlots(planned);
      if (slotsHint) {
        correctionMsg = correctionMsg ? `${correctionMsg}\n\n${slotsHint}` : slotsHint;
      }
      traceSend('entities-done');

      // Append the (possibly corrected) user turn to the LLM history. The UI
      // bubble was already stored optimistically at press time above.
      // Canonical extraction blocks ride with the wire content (chip = source
      // of truth); the editable textarea draft is advisory.
      this.history.push({ role: 'user', content: buildUserParts(userText, trimmedAttachments) });

      // P0-1 (continued): deliver the deterministic context to the model —
      // resolved entity IDs + planner slots as their own user-role context
      // turn right after the ask. The UI bubble below remains purely for
      // the human; the model must never again be told about IDs it cannot
      // see. Consecutive user turns are legal on both wire paths
      // (flatten + thought-signature) — buildMessages handles them.
      // Planner 'ask' wiring (refined after regression evidence): a hard
      // engine-level block breaks legitimate flows — the model can fill a
      // gap from conversation context or the item card, and planner intent
      // detection has false positives. Instead the missing fields ride as
      // an authoritative directive: ask ONE question if still unknown,
      // never guess. Execution-level validation in the tools remains the
      // hard gate for truly absent scalars (amounts, journal legs).
      const missingDirective =
        planned.plan === 'ask' && planned.missing.length > 0
          ? `⚠️ **حقول ناقصة في الطلب**: ${planned.missing.map((m) => m.questionAr).join('؛ ')} — إن لم تظهر قيمتها من كتلة الحل أعلاه أو سياق المحادثة أو بطاقة الصنف، اسأل المستخدم سؤالاً واحداً عنها أولاً، ولا تخمّنها أبداً قبل عرض أي بطاقة كتابة.`
          : null;
      if (entityBlockText || slotsHint || missingDirective) {
        const modelContext = [entityBlockText, slotsHint, missingDirective].filter(Boolean).join('\n\n');
        this.history.push({
          role: 'user',
          content: `[سياق حتمي مُحلَّل آلياً من قاعدة البيانات لهذا الطلب — اعتمده كما هو ولا تعيد البحث عنه]:\n${modelContext}`,
        });
      }

      // If we corrected something, show a notification to the user
      if (correctionMsg) {
        store.addMessage({
          role: 'assistant',
          kind: 'text',
          content: correctionMsg,
        });
      }

      this.iterationCount = 0;
      this.successfulWritesThisSend.clear();
      this.fabricationRetries = 0;
      this.failedWriteAttempts.clear();
      this.extraAdvertisedTools.clear();
      this.readCallCache.clear();
      this.writeCounter = 0;
      this.zeroResultSearches = 0;
      this.abortRequested = false; // fresh request — previous stop is consumed
      this.sendUsage = emptyUsage();
      // Refresh the session budget from live context (cached ≤60s).
      this.sessionTokenBudget = this.liveContextCache?.data?.tokenBudget ?? null;
      // Planner wiring (Phase 0): the deterministic write tool is guaranteed
      // advertisement for this send's cycles (see routeCycleToolsAsync).
      this.plannedWriteTool = planned.writeTool;

      await this.runLoop();
    } catch (e) {
      if (sendEpoch !== this.recoveryCount) return;
      const errorText = e instanceof Error ? e.message : String(e);
      this.store().addMessage({ role: 'assistant', kind: 'error', content: errorText });
    } finally {
      traceSend('cycle-end');
      // Phase-2 epoch guard: an abandoned send finishing late must not clear
      // the processing flag of a NEWER live send (recoverStuck already
      // cleared it for this epoch when it bumped the counter).
      if (sendEpoch === this.recoveryCount) this.store().setProcessing(false);
    }
  }

  /**
   * Cross-check a business-action claim against EVIDENCE: does any claimed
   * document number appear in a successful write tool result already present
   * in history? An honest follow-up summary of an earlier real write ("شو
   * صار؟" → "أنشأت PV-000123") must pass the anti-fabrication guard instead
   * of being deleted as a lie (which pressured the model to re-execute and
   * mint duplicates). Only claims with ZERO supporting evidence correct.
   */
  private claimMatchesExecutedWrite(content: string): boolean {
    const claimed = new Set<string>();
    const re = new RegExp(DOC_ANY_RE.source, 'gi');
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      claimed.add(m[0].toUpperCase());
    }
    const squash = (s: string): string => s.replace(/[\s-]+/g, '');
    // Recent SUCCESSFUL tool payloads only (failures/rejections are not evidence).
    const evidence: string[] = [];
    for (let i = this.history.length - 1; i >= 0 && evidence.length < 15; i--) {
      const h = this.history[i];
      if (h.role !== 'tool' || typeof h.content !== 'string') continue;
      // Failure results start with "خطأ:" / rejection text — only success
      // payloads count as evidence.
      if (/^\s*(خطأ:|تم رفض العملية)/.test(h.content)) continue;
      evidence.push(h.content.toUpperCase());
    }
    if (claimed.size > 0) {
      for (const flat of evidence) {
        const flatSquashed = squash(flat);
        for (const doc of claimed) {
          // Match raw AND separator-insensitive ("PV-000123" ≡ "PV 000123")
          // — comparing only squashed forms broke the common hyphenated case.
          if (doc && (flat.includes(doc) || flatSquashed.includes(squash(doc)))) return true;
        }
      }
      return false;
    }
    // Numberless claim ("أنشأت العميل بنجاح"): pass only when a recent
    // successful tool result mentions the same entity noun — an honest
    // follow-up summary after a real write. Otherwise it is fabrication.
    // (Numbered claims above stay strict: invented numbers need numbers.)
    const nouns = extractClaimedEntities(content);
    if (nouns.length === 0) return false;
    return evidence.some((flat) =>
      nouns.some((n) => {
        const up = n.toUpperCase();
        const en = NOUN_EN[n]?.toUpperCase();
        return flat.includes(up) || (en !== undefined && flat.includes(en));
      }),
    );
  }

  /**
   * Insert a tool result RIGHT AFTER its partner assistant(tool_calls)
   * message instead of the history tail. OpenAI-compatible providers require
   * the tool response to immediately follow its tool_call; appending at the
   * tail (after newer user/assistant turns) produced a dangling call → a
   * "tool message after user message" wire that providers reject forever.
   * The partner is located by scanning back for the assistant message that
   * carries this exact callId; fallback = tail (previous behaviour).
   */
  private pushToolResultAfterPartner(callId: string, content: string): void {
    const msg = { role: 'tool' as const, content, tool_call_id: callId };
    for (let i = this.history.length - 1; i >= 0; i--) {
      const m = this.history[i];
      if (m.role !== 'assistant') continue;
      const calls = (m as { tool_calls?: Array<{ id?: string }> }).tool_calls;
      if (Array.isArray(calls) && calls.some((tc) => tc && tc.id === callId)) {
        this.history.splice(i + 1, 0, msg);
        return;
      }
    }
    this.history.push(msg);
  }

  /**
   * Called by the UI when the user clicks confirm or reject on a pending
   * write tool call. Resumes the agent loop with the tool result (or rejection).
   */
  async resolveConfirmation(callId: string, approved: boolean): Promise<void> {
    const store = this.store();

    // Idempotency: prune the pending call BEFORE any await. The UI hides the
    // buttons on the synchronous status flip, but main-thread saturation can
    // process a second queued activation before React flushes — the old
    // "prune after execute" window executed the same financial write twice.
    const pending = findPendingCall(this.pendingWriteCalls, callId);
    if (!pending) return;
    const messageId = store.messages.find((m) => m.toolCall?.callId === callId)?.id;
    if (!messageId) {
      this.pendingWriteCalls = prunePendingCall(this.pendingWriteCalls, callId);
      return;
    }
    this.pendingWriteCalls = prunePendingCall(this.pendingWriteCalls, callId);
    if (store.messages.find((m) => m.id === messageId)?.toolCall?.status === 'executing') return;

    store.setProcessing(true);
    this.touchProgress();
    const myEpoch = this.recoveryCount;

    try {
      if (approved) {
        const postingCheck = await checkJevPostingTool(
          this.ctx.companyId,
          pending.toolName,
          resolveTool(pending.toolName),
          pending.args,
        );
        if (isPostingGuardBlocked(postingCheck.result)) {
          const reason = `تم منع التنفيذ بواسطة JEV: ${postingCheck.result.reason}`;
          const badge = postingBadge(postingCheck.result);
          if (myEpoch !== this.recoveryCount) return;
          const currentSummary = store.messages.find((m) => m.id === messageId)?.toolCall?.argsSummary ?? pending.argsSummary;
          store.updateToolCall(messageId, {
            status: 'error',
            argsSummary: [currentSummary, badge || reason].filter(Boolean).join(' — '),
            resultSummary: reason,
          });
          const key = ChatEngine.writeAttemptKey(pending.toolName, pending.args);
          this.failedWriteAttempts.set(key, (this.failedWriteAttempts.get(key) ?? 0) + 1);
          this.pushToolResultAfterPartner(callId, `خطأ: ${reason}`);
          if (this.pendingWriteCalls.length === 0) {
            this.iterationCount = 0;
            await this.runLoop();
          }
          return;
        }
        if (myEpoch !== this.recoveryCount) return;
        const badge = postingBadge(postingCheck.result);
        if (badge) {
          const currentSummary = store.messages.find((m) => m.id === messageId)?.toolCall?.argsSummary ?? pending.argsSummary;
          if (!currentSummary?.includes(badge)) {
            store.updateToolCall(messageId, {
              argsSummary: [currentSummary, badge].filter(Boolean).join(' — '),
            });
          }
        }
      }

      store.updateToolCall(messageId, { status: 'executing' });

      if (approved) {

        const outcome = await executeToolCall(pending.toolName, pending.args, this.ctx);
        if (myEpoch !== this.recoveryCount) return;

        if (outcome.ok) {
          store.updateToolCall(messageId, {
            status: 'success',
            resultSummary: summarizeResult(outcome.result),
          });

          // Mark as REALLY executed — the anti-fabrication guard allows
          // success claims only when at least one write landed here.
          this.successfulWritesThisSend.add(pending.toolName);
          // Session duplicate guard: a later IDENTICAL singleton (or batch
          // item) must be refused, not re-executed (live 2026-10-02:
          // PINV-0004 duplicated PINV-0001 after a batch failure).
          try {
            this.ledger.registerCompletedKeys([buildIdempotencyKey(pending.toolName, pending.args)]);
          } catch { /* ledger is best-effort */ }
          // READ-LOOP GUARD: a successful write changed the data — repeated
          // reads after this point are legitimate (fresh balance, fresh
          // list) and must execute again instead of hitting the cache.
          this.writeCounter++;

          // Batch tools hand back a batchId to run: the single approval the
          // user just gave covers the whole batch. Batch-Await: the batch
          // runs INSIDE the confirmation and the model receives the FINAL
          // state (progress + named failures) as the tool result — instead
          // of polling ai.batch_status (12 wasted polls in session
          // 2026-09-14) until MAX_ITERATIONS killed the loop. No second
          // approval round is ever requested.
          const batchId = (outcome.result as { startBatchRun?: unknown } | null)?.startBatchRun;
          if (typeof batchId === 'string' && batchId) {
            const detail = await this.startBatchRun(batchId, messageId);
            const enriched = {
              ...(outcome.result as Record<string, unknown>),
              batchOutcome: summarizeBatchOutcomeForModel(detail),
            };
            this.pushToolResultAfterPartner(callId, untrustedDataBlock('نتيجة أداة', JSON.stringify(enriched)));
          } else {
            this.pushToolResultAfterPartner(callId, untrustedDataBlock('نتيجة أداة', JSON.stringify(outcome.result)));
          }
        } else {
          store.updateToolCall(messageId, {
            status: 'error',
            resultSummary: outcome.error ?? 'خطأ غير معروف',
          });

          // Identical-retry guard bookkeeping: remember this exact call failed
          // so runLoop stops re-issuing confirmation cards for it forever.
          const key = ChatEngine.writeAttemptKey(pending.toolName, pending.args);
          this.failedWriteAttempts.set(key, (this.failedWriteAttempts.get(key) ?? 0) + 1);

          // The failure reaches the model WITH the structured guidance block
          // (classification + reason + fixHint) so the next reply guides the
          // user to the resolution instead of repeating the raw error.
          const guidance = outcome.errorClass ? `\n${renderErrorGuidance(outcome.errorClass)}` : '';
          this.pushToolResultAfterPartner(callId, `خطأ: ${outcome.error}${guidance}`);
        }
      } else {
        // Rejected
        store.updateToolCall(messageId, {
          status: 'rejected',
          resultSummary: 'تم رفض العملية من المستخدم',
        });

        this.pushToolResultAfterPartner(callId, 'تم رفض العملية من المستخدم. لا تحاول التنفيذ مرة أخرى.');
      }

      // OpenAI-compatible providers require one tool response per emitted call.
      // Resume only after every pending write call has been resolved.
      if (this.pendingWriteCalls.length === 0) {
        this.iterationCount = 0;
        await this.runLoop();
      }
    } catch (e) {
      if (myEpoch !== this.recoveryCount) return;
      const errorText = e instanceof Error ? e.message : String(e);
      this.store().addMessage({ role: 'assistant', kind: 'error', content: errorText });
    } finally {
      // Phase-2 epoch guard (same rationale as send's finally).
      if (myEpoch === this.recoveryCount) this.store().setProcessing(false);
    }
  }

  /**
   * Run a batch to completion after its single approval. Progress lands on
   * the same tool card after every chunk; the final summary message closes
   * the run WITH the named failures (الإصلاح الاستباقي — لا ملخص سلبي دون
   * اقتراح). Returns the final detail so the caller (Batch-Await) can feed
   * the true state to the model as the tool result. Stopping the whole
   * engine also stops the worker via the shared abort flag — the batch row
   * stays resumable.
   */
  private async startBatchRun(batchId: string, messageId: string): Promise<JobBatchDetail | null> {
    const runGeneration = this.recoveryCount;
    const store = this.store();
    // Pin the batch to its card so MessageBubble renders the live progress
    // card (persisted inside tool_call JSONB — survives reloads). Resume
    // flows own a plain TEXT message (no toolCall) — guard first: an
    // unconditional updateToolCall on a text message either crashes or
    // silently drops the batchId pin (P2).
    const hasCard = store.messages.some((m) => m.id === messageId && m.toolCall);
    if (hasCard) {
      store.updateToolCall(messageId, { batchId });
    }
    try {
      const final = await runBatch(this.ctx.companyId, this.ctx.userId, batchId, {
        shouldStop: () => this.abortRequested,
        onProgress: (detail) => {
          if (runGeneration !== this.recoveryCount) return;
          this.reportBatchProgress(messageId, 'executing', batchProgressLine(detail));
        },
      });
      if (runGeneration !== this.recoveryCount) return null;
      if (!final) {
        store.updateToolCall(messageId, { status: 'error', resultSummary: 'تعذّر قراءة حالة الدفعة' });
        return null;
      }
      const line = batchProgressLine(final);
      this.reportBatchProgress(
        messageId,
        final.status === 'done' || final.status === 'partial' ? 'success' : 'error',
        line,
      );
      // الإصلاح الاستباقي: الفاشلة بأسمائها وأسبابها في الرسالة نفسها —
      // "اكتملت جزئياً... فشل: كنافة (السبب)" لا "اسألني عن تفاصيل الفاشلة".
      const failedNamed = final.items
        .filter((i) => i.status === 'failed')
        .slice(0, 6)
        .map((i) => `${batchItemLabel(i)} (${(i.lastError ?? '؟').slice(0, 80)})`);
      const failedNote = failedNamed.length > 0 ? ` — فشل: ${failedNamed.join('؛ ')}` : '';
      const finalContent =
        final.status === 'done'
          ? `اكتملت الدفعة: ${line}`
          : final.status === 'partial'
            ? `اكتملت الدفعة جزئياً: ${line}${failedNote} — إن كان المفقود/الفاشل كياناً جديداً فاسأل المستخدم إن أراد إنشاءه ثم أعد الفاشلة`
            : `توقفت الدفعة (${final.status}): ${line} — قل "تابع" للاستئناف في أي وقت`;
      store.addMessage({
        role: 'assistant',
        kind: final.status === 'done' ? 'text' : 'error',
        content: finalContent,
      });
      // Harness memory: the LLM must remember that this batch finished and
      // how it finished — otherwise the next "استمر" has no completion to
      // build on. Mirror the UI message into the LLM history.
      this.history.push({ role: 'assistant', content: finalContent });
      // سجل المهمة: الدفعة المنتهية (وحدها) تدخل الذاكرة مع كياناتها المنفَّذة
      // (status=done فقط) — فلا ينسى المساعد ما نُفّذ ولا يعيد إنشاء كياناته.
      // ومفاتيح عدم التكرار: نفس العنصر بحرفيته لا يُعاد في دفعة لاحقة
      // (الجلسة 2026-09-24: فواتير مكررة عبر دفعتين مختلفتين).
      try {
        this.ledger.recordFromBatchDetail(final);
        this.ledger.registerCompletedKeys(completedKeysOf(final));
      } catch { /* الذاكرة خدمة إضافية — لا تُسقط الدورة أبداً */ }
      return final;
    } catch (e) {
      if (runGeneration !== this.recoveryCount) return null;
      const errorText = e instanceof Error ? e.message : String(e);
      this.reportBatchProgress(messageId, 'error', errorText);
      this.history.push({ role: 'assistant', content: errorText });
      return null;
    }
  }

  /**
   * Report batch progress onto a message: the tool card when the message
   * carries one (approval flows), otherwise the message text itself
   * (resumed runs, which own a plain text message). Never both — the live
   * BatchProgressCard already shows substance.
   */
  private reportBatchProgress(
    messageId: string,
    status: 'executing' | 'success' | 'error',
    line: string,
  ): void {
    this.touchProgress();
    const store = this.store();
    const hasCard = store.messages.some((m) => m.id === messageId && m.toolCall);
    if (hasCard) {
      store.updateToolCall(messageId, { status, resultSummary: line });
    } else {
      store.updateMessageContent(messageId, line);
    }
  }

  /**
   * Resume a persisted batch (running/paused/partial) — used by the resume
   * banner after restarts and by "تابع" follow-ups. The original approval
   * still covers the run: no new confirmation round is requested. Owns a
   * plain text message that doubles as the progress line.
   *
   * Returns whether a worker was actually started: `started:false` means the
   * caller should surface `message` itself (busy, already done, or failures
   * so permanent that re-running reproduces them verbatim).
   */
  async resumeBatchById(batchId: string): Promise<{ started: boolean; message: string }> {
    const store = this.store();
    if (store.isProcessing || isBatchActive(batchId)) {
      // Already driven here — no second loop (P1 double-worker guard).
      return { started: false, message: 'المعالج مشغول الآن — انتظر انتهاء العملية الحالية ثم أعد المحاولة' };
    }
    store.setProcessing(true);
    this.touchProgress();
    const resumeEpoch = this.recoveryCount;
    try {
      const got = await getBatch(batchId, { companyId: this.ctx.companyId, userId: this.ctx.userId });
      if (!got.success || !got.data) {
        const msg = got.error || 'الدفعة غير موجودة';
        store.addMessage({ role: 'assistant', kind: 'error', content: msg });
        this.history.push({ role: 'assistant', content: msg });
        return { started: false, message: msg };
      }
      const detail = got.data;
      if (detail.status === 'done') {
        const msg = 'الدفعة مكتملة أصلاً — لا شيء لاستئنافه';
        store.addMessage({ role: 'assistant', kind: 'text', content: msg });
        this.history.push({ role: 'assistant', content: msg });
        return { started: false, message: msg };
      }
      if (detail.status === 'cancelled') {
        const msg = 'الدفعة ملغاة — أنشئ دفعة جديدة بدلاً من ذلك';
        store.addMessage({ role: 'assistant', kind: 'error', content: msg });
        this.history.push({ role: 'assistant', content: msg });
        return { started: false, message: msg };
      }
      // P5: nothing left to resume — a partial/running batch with no
      // queued/running items is TERMINAL work; running it again just
      // re-emits the same summary (6 duplicate "اكتملت جزئياً" messages in
      // session 2026-09-14 from repeated استمر on a finished partial batch).
      const pendingItems = (detail.items ?? []).filter(
        (i) => i.status === 'queued' || i.status === 'running',
      ).length;
      if (pendingItems === 0 && (detail.status === 'partial' || detail.status === 'running')) {
        const failedNamed = (detail.items ?? [])
          .filter((i) => i.status === 'failed')
          .slice(0, 6)
          .map((i) => batchItemLabel(i));
        const msg = `لا جديد للاستئناف — الدفعة اكتملت جزئياً سابقاً (${batchProgressLine(detail)})${failedNamed.length > 0 ? ` — الفاشل: ${failedNamed.join('؛ ')}` : ''}. قل "أعد الفاشلة" إن أردت التصحيح — ولا تستدعِ الاستئناف مجدداً لهذه الدفعة (تكراره يولّد نفس الرسالة).`;
        // الجلسة 2026-09-24: "استمر" المتكرر على دفعة منتهية ولّد 5 رسائل
        // متطابقة تلوث السياق — لا تدفع نفس الرسالة مرتين متتاليتين.
        const lastContent = store.messages.length > 0
          ? String(store.messages[store.messages.length - 1]?.content ?? '')
          : '';
        if (lastContent === msg) return { started: false, message: msg };
        store.addMessage({ role: 'assistant', kind: 'error', content: msg });
        this.history.push({ role: 'assistant', content: msg });
        return { started: false, message: msg };
      }
      if (detail.failedCount > 0) {
        // Permanent failures (bad ref, posted-document guard, duplicate…)
        // re-fail IDENTICALLY on every resume — users rightly read that as
        // "resume never works". Refuse honestly with per-item fixes instead
        // of burning a worker cycle to land on the same partial state.
        const failed = (detail.items ?? []).filter((i) => i.status === 'failed');
        const plan = planBatchResume(failed);
        if (plan.action === 'refuse-permanent') {
          store.addMessage({ role: 'assistant', kind: 'error', content: plan.message });
          this.history.push({ role: 'assistant', content: plan.message });
          return { started: false, message: plan.message };
        }
        const retry = await aiApi.batchRetryFailed(this.ctx.companyId, this.ctx.userId, batchId);
        if (!retry.success) {
          const msg = retry.error || 'فشل إعادة العناصر الفاشلة';
          store.addMessage({ role: 'assistant', kind: 'error', content: msg });
          this.history.push({ role: 'assistant', content: msg });
          return { started: false, message: msg };
        }
      } else if (detail.status === 'paused') {
        const unpause = await aiApi.batchSetStatus(this.ctx.companyId, this.ctx.userId, batchId, 'running');
        if (!unpause.success) {
          const msg = unpause.error || 'فشل إلغاء الإيقاف';
          store.addMessage({ role: 'assistant', kind: 'error', content: msg });
          this.history.push({ role: 'assistant', content: msg });
          return { started: false, message: msg };
        }
      }
      const messageContent = `استئناف الدفعة: ${detail.title || batchId}`;
      const messageId = store.addMessage({
        role: 'assistant',
        kind: 'text',
        content: messageContent,
      });
      this.history.push({ role: 'assistant', content: messageContent });
      this.abortRequested = false;
      await this.startBatchRun(batchId, messageId);
      return { started: true, message: messageContent };
    } catch (e) {
      // P2 fix: this path had try/finally but NO catch — getBatch /
      // batchRetryFailed / batchSetStatus rejections vanished silently (and
      // risked unhandled rejections). Surface an honest error instead.
      const errorText = e instanceof Error ? e.message : String(e);
      const msg = `فشل استئناف الدفعة: ${errorText}`;
      store.addMessage({ role: 'assistant', kind: 'error', content: msg });
      this.history.push({ role: 'assistant', content: msg });
      return { started: false, message: msg };
    } finally {
      // Phase-2 epoch guard (same rationale as send's finally).
      if (resumeEpoch === this.recoveryCount) store.setProcessing(false);
    }
  }

  /** Dispose all renderer-side state at an authentication boundary. */
  disposeSession(): void {
    this.requestStop();
    this.recoveryCount++;
    this.reset();
    aiPersistence.dispose();
    clearAttachmentBlobs();
  }

  /** Start a fresh conversation. Invalidates any in-flight async work. */
  reset(): void {
    // Bump epoch FIRST so orphaned runLoop/resolveConfirmation/streams die.
    this.recoveryCount++;
    this.abortRequested = true;
    this.history = [];
    this.pendingWriteCalls = [];
    this.iterationCount = 0;
    this.successfulWritesThisSend.clear();
    this.failedWriteAttempts.clear();
    this.readCallCache.clear();
    this.writeCounter = 0;
    this.zeroResultSearches = 0;
    this.extraAdvertisedTools.clear();
    this.fabricationRetries = 0;
    this.liveContextCache = null;
    this.scopedCompanyId = null;
    this.ledger.clear();
    this.sendUsage = emptyUsage();
    this.sessionUsage = emptyUsage();
    this.sessionTokenBudget = null;
    this.budgetWarned = false;
    this.store().setProcessing(false);
    this.store().clearMessages();
    this.touchProgress();
  }

  /**
   * Regenerate the last assistant reply. Removes the previous user/assistant
   * pair from BOTH the UI transcript and the LLM history, then re-sends the
   * same user text as a fresh turn. (The old UI-only path called send()
   * directly, duplicating the user bubble in the transcript AND doubling the
   * turn inside the 30-message context window — every click added another
   * copy and confused the model. The old assistant reply is dropped too,
   * never kept alongside its replacement.)
   * No-op while processing or when no previous user turn exists.
   */
  async regenerate(): Promise<void> {
    const store = this.store();
    if (store.isProcessing || this.pendingWriteCalls.length > 0) return;
    const messages = store.messages;
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && m.role === 'user' && m.kind === 'text') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx < 0) return;
    const text = String(messages[lastUserIdx]?.content ?? '');
    if (!text.trim()) return;
    // Drop the user turn and everything after it (its assistant reply,
    // cards, follow-ups) from the transcript…
    store.truncateMessages(lastUserIdx);
    // …and the matching tail from the LLM history (system prompt at [0]
    // is preserved; drop trailing user/assistant/tool turns).
    const h = this.history.length;
    const isUserTurn = (idx: number): boolean => {
      const m = this.history[idx];
      return !!m && m.role === 'user';
    };
    // Find the last user turn in LLM history and cut from there.
    let cutAt = -1;
    for (let i = h - 1; i >= 0; i--) {
      if (isUserTurn(i)) {
        cutAt = i;
        break;
      }
    }
    if (cutAt > 0) {
      this.history = this.history.slice(0, cutAt);
    } else if (cutAt === 0) {
      // Only the system message may precede it — keep index 0 intact.
      this.history = this.history.slice(0, this.history[0]?.role === 'system' ? 1 : 0);
    }
    await this.send(text);
  }

  /**
   * Company-switch guard: the engine is a singleton, but its history belongs
   * to ONE tenant. When the active company changes mid-session, the old
   * conversation's context (entities, documents, VAT rate) silently leaks into
   * the new company's requests — a cross-tenant data-hygiene bug. UI mounts
   * call this on companyId change; it preserves the on-screen messages unless
   * asked to wipe them (the LLM history is always discarded).
   */
  ensureCompanyScope(companyId: string): void {
    if (this.scopedCompanyId === null) {
      this.scopedCompanyId = companyId;
      return;
    }
    if (this.scopedCompanyId === companyId) return;
    // Different tenant — drop LLM history + caches; keep the UI transcript
    // (it is already persisted per-company) but the model starts clean.
    this.scopedCompanyId = companyId;
    this.history = [];
    this.pendingWriteCalls = [];
    this.iterationCount = 0;
    this.successfulWritesThisSend.clear();
    this.failedWriteAttempts.clear();
    this.liveContextCache = null;
    this.extraAdvertisedTools.clear();
    // سجل المهمة يخص مستأجراً واحداً — طلبه وكياناته لا يعبَران عبر الشركات.
    this.ledger.clear();
    // Token meter belongs to the session too — a new tenant starts at zero.
    this.sendUsage = emptyUsage();
    this.sessionUsage = emptyUsage();
    this.sessionTokenBudget = null;
    this.budgetWarned = false;
    // P1 fix: bump the epoch so an in-flight runLoop from the OLD tenant dies
    // at its next epoch check instead of writing old-tenant tool results into
    // the NEW tenant's (emptied) history without a system prompt.
    this.recoveryCount++;
    // P1 fix (cross-tenant transcript leak): the store's sessionId still
    // points at the OLD company's session row. The next save would UPDATE
    // that row's company scope check to 0 rows and then INSERT a brand-new
    // session under the NEW company containing the ENTIRE old-tenant
    // transcript (customer names, balances, tool args). Detach first — the
    // next save creates a fresh session under the current tenant.
    this.store().setSessionId(null);
  }

  /**
   * Called when the final reply claims business actions with zero executed
   * writes behind them (or carries silently-stripped imitation blocks).
   *
   * Removes the fabricated bubble, injects a mandatory correction turn into
   * the LLM history and resumes the loop so the model either calls the REAL
   * tool or honestly admits nothing was done. Bounded to 2 retries — then
   * an explicit failure is shown instead of a lie.
   */
  private async correctFabricatedReply(
    streamingId: string | null,
    streamedContent: boolean,
    extraContext?: string,
  ): Promise<void> {
    this.fabricationRetries++;
    this.touchProgress();

    // Remove the fabricated bubble (streamed replies are already rendered).
    if (streamedContent && streamingId) {
      this.store().removeMessage(streamingId);
    }

    if (this.fabricationRetries > 2) {
      this.store().addMessage({
        role: 'assistant',
        kind: 'error',
        content:
          'تعذّر تنفيذ العملية: أجاب المساعد دون استدعاء أدوات فعلية. لم يُسجَّل أي شيء. أعِد صياغة الطلب أو نفّذ العملية من الشاشات مباشرة.',
      });
      return;
    }

    this.history.push({
      role: 'user',
      content:
        '[تنبيه نظام — إلزامي]: ردّك الأخير ادّعى تنفيذ عملية (إنشاء/ترحيل مستند أو قيد) دون استدعاء أي أداة كتابة حقيقية، وهذا ممنوع تماماً ولن يُعرض على المستخدم. أكمل الآن بأحد أمرين فقط: (1) استدعِ الأداة المناسبة فعلياً بالمعطيات المتوفرة عبر function-calls، أو (2) أقرّ بوضوح أن العملية لم تُنفَّذ واذكر السبب.' +
        (extraContext ?? ''),
    });

    await this.runLoop();
  }

  /**
   * Rebuild internal LLM history from the persisted ChatMessage[] so the
   * model has full conversation context when a saved session is resumed.
   *
   * Harness best practice: the LLM must see the SAME history the user saw —
   * including tool_calls + tool_results and attachment extractions — otherwise
   * the next "استمر" has no memory of what was done. We reconstruct the full
   * sequence from ChatMessages (UI store) and rely on buildMessages() to
   * flatten it safely when thought_signature is absent (Gemini-safe).
   */
  async restoreHistorySync(messages: ChatMessage[]): Promise<void> {
    const history: LlmMessage[] = [];

    // سجل المهمة: يُعاد بناؤه من رسائل الجلسة المحفوظة قبل بناء البرومبت —
    // الطلبات الكاملة تُحقن فوراً، وتفاصيل الدفعات تُرطَّب من قاعدة البيانات
    // خلفياً (فلا ينسى المساعد المهمة بعد إعادة فتح الجلسة).
    this.ledger.clear();
    this.ledger.rebuildFromMessages(messages ?? []);

    // Inject a fresh system prompt first so the LLM has current context
    // (company, currency, date, user info, available tools, active skills).
    // Use the full recent user history to seed sticky trigger skills, not just
    // the last message — otherwise "استمر" drops the domain skill.
    const tools = getVisibleTools();
    const aggregatedUserText = messages
      .filter((m) => m && m.role === 'user' && m.kind === 'text')
      .slice(-3)
      .map((m) => String(m.content || ''))
      .join(' ');
    const activeSkills = this.activeSkillsForMessage(aggregatedUserText);

    const liveContext = this.liveContextCache?.data ?? {};

    history.push({
      role: 'system',
      content: buildSystemPrompt({
        tools,
        activeSkills,
        liveContext,
        ledgerBlock: this.ledger.render(),
      }),
    });

    for (const msg of messages) {
      if (!msg || typeof msg.role !== 'string') continue;
      if (msg.role === 'user' && msg.kind === 'text') {
        // Attachments survive reload as metadata + extractedText — rebuild the
        // same authoritative context blocks the original send used, so the LLM
        // still sees file extractions after the binary expired.
        let content: string | null = String(msg.content ?? '');
        if (msg.attachments && msg.attachments.length > 0) {
          try {
            const blocks = msg.attachments
              .filter((a) => a && a.name && a.kind)
              .map((a) => attachmentContextBlock(a.name, a.kind, a.extractedText));
            content = [msg.content, ...blocks].filter(Boolean).join('\n\n');
          } catch {
            // attachment block is best-effort
          }
        }
        history.push({ role: 'user', content });
      } else if (msg.role === 'assistant' && msg.kind === 'text') {
        if (msg.content) history.push({ role: 'assistant', content: String(msg.content) });
      } else if (msg.role === 'assistant' && msg.kind === 'error') {
        if (msg.content) history.push({ role: 'assistant', content: String(msg.content) });
      } else if (msg.role === 'assistant' && msg.kind === 'tool' && msg.toolCall) {
        const tc = msg.toolCall;
        // Skip cards that never reached the LLM (should not happen after
        // normalization, but guard anyway). Normalized stale cards become
        // rejected/error and ARE kept — the LLM must see the outcome.
        // Reconstruct the two-part sequence: assistant(tool_calls) + tool(result)
        history.push({
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: tc.callId,
              type: 'function',
              function: {
                name: tc.toolName,
                arguments: JSON.stringify(tc.args ?? {}),
                ...(tc.thoughtSignature ? { thought_signature: tc.thoughtSignature } : {}),
              },
            },
          ],
        });
        let toolContent: string;
        if (tc.status === 'success') {
          toolContent = tc.resultSummary || '✅ تم بنجاح';
        } else if (tc.status === 'error') {
          const base = tc.resultSummary || 'خطأ غير معروف';
          // Re-attach structured guidance so the LLM sees the same help the
          // live runLoop injected — otherwise retried "استمر" has no fixHint.
          try {
            const cls = classifyToolError(base);
            toolContent = `خطأ: ${base}\n${renderErrorGuidance(cls)}`;
          } catch {
            toolContent = `خطأ: ${base}`;
          }
        } else if (tc.status === 'rejected') {
          toolContent = 'تم رفض العملية من المستخدم. لا تحاول التنفيذ مرة أخرى.';
        } else {
          // pending-confirmation / executing are normalized on load, but handle
          toolContent = tc.resultSummary
            ? `خطأ: ${tc.resultSummary}`
            : 'انتهت الجلسة قبل تأكيد العملية — لم تُنفّذ';
        }
        history.push({ role: 'tool', content: toolContent, tool_call_id: tc.callId });
      }
    }

    // Phase-2: bound stored history on restore too (long persisted sessions).
    this.history = compactHistory(history, HISTORY_KEEP_MESSAGES);
    // This restored history belongs to the currently active company (the
    // persistence layer already scoped the load by companyId). Pin it so the
    // tenant guard does not wipe it on the next send.
    this.scopedCompanyId = this.ctx.companyId || null;

    // ترطيب غير متزامن: تفاصيل الدفعات (المنفَّذ فعلاً فقط يدخل حارس
    // التكرار) تُجلب من قاعدة البيانات وتُضاف إلى الذاكرة — best-effort.
    const persistedBatchIds = (messages ?? [])
      .map((m) => (m?.toolCall?.toolName === 'ai.enqueue_batch' ? m.toolCall.batchId : undefined))
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    // P1 batch DB reads: hydrate batches concurrently + await before
    // rendering the ledger, then re-check epoch before mutating history[0].
    const restoreEpoch = this.recoveryCount;
    if (persistedBatchIds.length > 0) {
      await this.hydrateLedgerBatches(persistedBatchIds);
      if (restoreEpoch !== this.recoveryCount) return;
    }

    // Restore must inject pinned memory + fresh live context too, not rely
    // on the next send() to rebuild history[0]. Deadline-guarded + epoch-safe.
    const companyId = this.ctx.companyId;
    const [memoryBlock, restoredLiveContext] = await Promise.all([
      deadlineOr(loadMemoryBlock(companyId), 3000, null, 'restore-memory').catch(() => null),
      deadlineOr(this.fetchLiveContext(), 3000, this.liveContextCache?.data ?? {}, 'restore-live').catch(() => this.liveContextCache?.data ?? {}),
    ]);
    if (restoreEpoch !== this.recoveryCount) return;
    if (this.history.length > 0 && this.history[0]?.role === 'system') {
      this.history[0] = {
        ...this.history[0],
        content: buildSystemPrompt({
          tools,
          activeSkills,
          liveContext: restoredLiveContext,
          ledgerBlock: this.ledger.render(),
          memoryBlock,
        }),
      };
    }
  }

  /**
   * ترطيب سجل المهمة بعد استعادة جلسة محفوظة: لكل بطاقة enqueue_batch ناجحة
   * تُجلب تفاصيلها من قاعدة البيانات ويُسجَّل تقدمها في "ما نُفّذ" — الكيانات
   * المنفَّذة (done فقط) تدخل حارس التكرار، والفاشل يبقى قابلاً لإعادة الإنشاء.
   */
  private async hydrateLedgerBatches(batchIds: string[]): Promise<void> {
    // P1 batch DB reads: parallel reads (was sequential for..await), keep
    // cap 10, best-effort per batch, shared Ledger mutations applied on completion.
    await Promise.all(
      batchIds.slice(0, 10).map(async (batchId) => {
        try {
          const got = await getBatch(batchId, { companyId: this.ctx.companyId, userId: this.ctx.userId });
          if (got.success && got.data) {
            this.ledger.recordFromBatchDetail(got.data);
            this.ledger.registerCompletedKeys(completedKeysOf(got.data));
          }
        } catch { /* الذاكرة خدمة إضافية — لا تعيق الاستعادة أبداً */ }
      })
    );
  }

  // ─── Private ─────────────────────────────────────────────────────────────

  /**
   * Context-window budget: long sessions grew this.history without bound —
   * a 40+ message conversation eventually trips provider context limits
   * (or degrades into huge, slow, costly requests). The window keeps the
   * system prompt (index 0) plus the most recent messages, SNAPPED to a
   * safe boundary so we never orphan a tool result from its tool_call.
   */
  // Wire/storage budgets live in ./contextWindow (Phase-2 extraction):
  // CONTEXT_WINDOW_MESSAGES (30/wire) + HISTORY_KEEP_MESSAGES (90/stored).

  /**
   * Slice history to the context budget without breaking conversation
   * invariants:
   *   - the system message is always kept (index 0);
   *   - the slice never STARTS on a `tool` message (its assistant tool_call
   *     partner must come with it);
   *   - the slice never STARTS mid-pair after an assistant(tool_calls) —
   *     the following tool results must not be orphaned;
   *   - the DROPPED prefix is compressed into one digest message so the
   *     business memory of earlier turns (created documents, resolved
   *     entities, user decisions) survives long sessions.
   */
  private windowedHistory(): LlmMessage[] {
    // Defensive: filter any undefined / malformed entries that may have slipped
    // in from a corrupted persisted session — the reported "Cannot read
    // properties of undefined (reading 'role')" came from a hole here.
    // Phase-2: windowing itself lives in ./contextWindow (pure, tested);
    // this keeps the stored-history hole cleanup, then delegates.
    const h = (this.history || []).filter((m): m is LlmMessage => !!m && typeof (m as LlmMessage).role === 'string');
    if (h.length !== this.history.length) this.history = h;
    return windowHistory(h);
  }

  /**
   * Build the messages array for the LLM request. Clones each message and its
   * tool_calls to avoid mutating history. Also ensures that if ANY tool_call
   * across the ENTIRE history has thought_signature, ALL tool_calls in every
   * assistant message get it — Gemini requires thought_signature on every
   * functionCall when using tools, even on older turns.
   *
   * If NO thought_signature exists anywhere in history (e.g. after session
   * restore or when the provider did not emit one), **tool_call+tool-result
   * pairs are flattened into single assistant text messages** so the LLM
   * retains execution context without triggering Gemini's 400 rejection.
   * This also prevents infinite tool-call loops because the LLM can see that
   * its previous call was already executed.
   *
   * The input is first windowed (see CONTEXT_WINDOW_MESSAGES) so unbounded
   * sessions stop growing every request.
   */
  private buildMessages(): LlmMessage[] {
    const history = this.windowedHistory();

    // First pass: find any thought_signature across all (windowed) assistant messages
    let globalTs: string | undefined;
    let hasAnyToolCalls = false;
    for (const m of history) {
      if (m.tool_calls && m.tool_calls.length > 0) {
        hasAnyToolCalls = true;
        for (const call of m.tool_calls) {
          if (call.function?.thought_signature) {
            globalTs = String(call.function.thought_signature);
            break;
          }
        }
        if (globalTs) break;
      }
    }

    // ── Thread-safe path (thought_signature available) ──────────────
    if (globalTs || !hasAnyToolCalls) {
      return pruneMediaForWire(history.map((message) => {
        const tool_calls = message.tool_calls?.map((call) => {
          const fn = { ...call.function };
          if (globalTs && !fn.thought_signature) {
            fn.thought_signature = globalTs;
          }
          return { ...call, function: fn };
        });
        return { ...message, tool_calls };
      }));
    }

    // ── Thought-signature absent → flatten tool_call+tool pairs ────
    // Each assistant(tool_calls) + tool(...) pair is merged into a single
    // assistant text message so Gemini sees only user/assistant turns.
    const result: LlmMessage[] = [];
    let pendingPreText: string | null = null;   // text before the tool_calls
    let pendingCallNames: string[] | null = null; // function names to merge

    for (const m of history) {
      if (!m || typeof m.role !== 'string') continue;
      if (m.role === 'tool') {
        // Pair with the preceding assistant tool_call message
        const names = pendingCallNames?.join(', ') ?? 'tools';
        const resultText = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
        const text = pendingPreText
          ? `${pendingPreText}\n\n[TOOL_RESULT: ${names}]\n${resultText}`
          : `[TOOL_RESULT: ${names}]\n${resultText}`;
        result.push({ role: 'assistant', content: text });
        pendingPreText = null;
        pendingCallNames = null;
        continue;
      }

      if (m.tool_calls && m.tool_calls.length > 0) {
        try {
          pendingPreText = llmTextOf(m.content);
        } catch {
          pendingPreText = null;
        }
        pendingCallNames = m.tool_calls.map((tc) => tc.function?.name ?? 'tool');
        continue;
      }

      // Normal user / assistant text message
      result.push({ ...m, tool_calls: undefined });
    }

    // Unpaired tool calls at the very end (shouldn't happen, but be safe)
    if (pendingCallNames) {
      const tail = pendingPreText
        ? `${pendingPreText}\n\n[TOOL_CALLED: ${pendingCallNames.join(', ')} — لم يتم إرجاع نتيجة بعد]`
        : `[TOOL_CALLED: ${pendingCallNames.join(', ')} — لم يتم إرجاع نتيجة بعد]`;
      result.push({ role: 'assistant', content: tail });
    }

    // Gemini rejects requests ending with an assistant ("model") turn.
    // If the last message is assistant, append a synthetic user turn so
    // the alternation is preserved.
    if (result.length > 0 && result[result.length - 1].role === 'assistant') {
      result.push({ role: 'user', content: 'أكمل من فضلك.' });
    }

    return pruneMediaForWire(result);
  }

  /**
   * Stop-generation request: set by the UI stop button while streaming.
   * The runLoop checks it (a) between iterations and (b) on every streamed
   * chunk — an aborted request finalizes the partial text honestly instead
   * of hammering the provider to completion.
   */
  private abortRequested = false;

  /** Request the current generation to stop at the next safe point. */
  requestStop(): void {
    this.abortRequested = true;
  }

  private consumeAbort(): boolean {
    const was = this.abortRequested;
    this.abortRequested = false;
    return was;
  }

  /**
   * Stall heartbeat: the timestamp of the last OBSERVED forward progress
   * (cycle start, streamed chunk, finished tool call, new iteration, batch
   * progress report). The UI watchdog compares it against the clock — if the
   * engine claims to be processing but nothing moved for longer than every
   * legitimate timeout on the path (provider 90s, stream watchdog 120s),
   * the cycle is genuinely wedged and must be force-recovered so the user
   * can always type the next request.
   */
  lastProgressAt = 0;

  /**
   * Recovery generation: bumped by every recoverStuck(). Long-running async
   * work (a provider call that finally resolves AFTER the watchdog already
   * recovered the UI) captures the generation at entry and quietly abandons
   * its results when it no longer matches — otherwise the late reply lands
   * on top of the recovered state and confuses the next request.
   */
  recoveryCount = 0;

  touchProgress(): void {
    this.lastProgressAt = Date.now();
  }

  stallSignature(): Record<string, unknown> {
    return {
      iterationCount: this.iterationCount,
      historyLength: this.history.length,
      pendingWrites: this.pendingWriteCalls.length,
      msSinceProgress: Date.now() - this.lastProgressAt,
    };
  }

  /**
   * Force-recover a wedged cycle: stop any in-flight generation, clear the
   * busy flag (which re-enables the input), and leave an honest message.
   * Called ONLY by the UI stall watchdog — never by the engine itself.
   */
  recoverStuck(message: string): void {
    const sig = this.stallSignature();
    console.warn('[ai] stall watchdog: no engine progress for', sig.msSinceProgress, 'ms — forcing recovery', sig);
    this.abortRequested = true;
    this.failedWriteAttempts.clear();
    // Phase-2: terminate pending confirmation cards honestly instead of
    // leaving them blocking every future send (the pending guard) while
    // their loop is dead. Cards flip to error in the UI and the wire gets
    // a matching tool result so no tool_call is left dangling.
    for (const pending of this.pendingWriteCalls) {
      const msgId = this.store().messages.find((m) => m.toolCall?.callId === pending.callId)?.id;
      if (msgId) {
        this.store().updateToolCall(msgId, {
          status: 'error',
          resultSummary: 'أُلغيت العملية باسترداد الجلسة (انتهت المهلة) — لم تُنفَّذ',
        });
      }
      this.pushToolResultAfterPartner(
        pending.callId,
        'خطأ: أُلغيت العملية باسترداد الجلسة بعد انتهاء مهلة التنفيذ — لم تُنفَّذ. لا تعِد إنشاءها دون طلب جديد صريح من المستخدم.',
      );
    }
    this.pendingWriteCalls = [];
    this.recoveryCount++;
    this.store().addMessage({ role: 'assistant', kind: 'error', content: message });
    this.store().setProcessing(false);
    this.touchProgress();
  }

  /**
   * Intent-routed tool selection for one loop turn: ALWAYS-ON core + domain
   * groups matched against the user's recent messages + tools the model
   * already called (adaptive expansion). Bounded ≤ MAX_ADVERTISED_TOOLS.
   *
   * JEV hybrid (Phase J1): tries jevRouteToolsForCycle (calibrated Choice,
   * ~80ms) first; on miss/timeout/disabled falls back to keyword router.
   * Never blocks chat — every failure path returns legacy routing.
   */
  /**
   * Guarantee the planner's named write tool is advertised this cycle.
   * The 48-cap slicing is tier-round-robin, so a broad intent can still
   * slice the one tool this turn deterministically needs — replacing the
   * LAST (lowest-tier) advertised tool costs nothing vs. a wasted cycle
   * plus an app.find_tools rediscovery round-trip.
   */
  private ensurePlannedToolAdvertised(llmTools: LlmTool[]): LlmTool[] {
    const name = this.plannedWriteTool;
    if (!name || llmTools.some((t) => t.function.name === name)) return llmTools;
    const def = getVisibleTools().find((t) => t.name === name);
    if (!def) return llmTools;
    const [lit] = toLlmTools([def]);
    if (llmTools.length === 0) return lit ? [lit] : llmTools;
    return lit ? [...llmTools.slice(0, -1), lit] : llmTools;
  }

  private async routeCycleToolsAsync(): Promise<LlmTool[]> {
    const start = Date.now();
    this.touchProgress();
    let jevIntent: string | null = null;
    let jevConfidence: number | undefined;
    try {
      // A1: outer deadline — this was the ONLY preamble await with no guard.
      // A wedged getJevConfig DB read delayed the first provider byte
      // forever. On expiry the sync keyword router below serves instantly.
      const jevRouted = await deadlineOr(
        jevRouteToolsForCycle(this.ctx.companyId, this.history, this.plannedWriteTool
          ? new Set([...this.extraAdvertisedTools, this.plannedWriteTool])
          : this.extraAdvertisedTools),
        ROUTER_DEADLINE_MS,
        null,
        'jev-router',
      );
      if (jevRouted && jevRouted.jevUsed) {
        jevIntent = String(jevRouted.intent);
        jevConfidence = jevRouted.confidence;
        const latencyMs = Date.now() - start;
        // Cached hits cost zero tokens — record honestly (no phantom cost).
        const estTokens = jevRouted.cached ? 0 : 250;
        recordJevMetric({
          at: Date.now(),
          label: jevRouted.cached ? 'router-cached' : 'router',
          latencyMs,
          inputTokens: estTokens,
          outputTokens: 0,
          costUsd: estimateJevCost(estTokens),
          confidence: jevConfidence,
          intent: jevIntent,
          jevUsed: true,
        });
        if (jevIntent) recordJevRoute(jevIntent, jevConfidence ?? 0, latencyMs);
        if (jevRouted.dropped > 0) {
          console.warn(
            `[ai][jev] router dropped ${jevRouted.dropped} tools ` +
            `(intent=${jevRouted.intent} conf=${jevRouted.confidence.toFixed(2)}); advertised=${jevRouted.tools.length}`,
          );
        } else if (jevRouted.confidence > 0) {
          console.info(`[ai][jev] router intent=${jevRouted.intent} conf=${jevRouted.confidence.toFixed(2)} ${latencyMs}ms`);
        }
        return this.ensurePlannedToolAdvertised(toLlmTools(jevRouted.tools));
      }
    } catch (e) {
      console.warn('[ai][jev] router failed, falling back to keyword router', e);
    }
    // Fallback — legacy keyword router (always succeeds)
    const routed = routeToolsForCycle(this.history, this.plannedWriteTool
      ? new Set([...this.extraAdvertisedTools, this.plannedWriteTool])
      : this.extraAdvertisedTools);
    const latencyMs = Date.now() - start;
    recordJevMetric({
      at: Date.now(),
      label: 'router-fallback',
      latencyMs,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      jevUsed: false,
    });
    if (routed.dropped > 0) {
      console.warn(
        `[ai] tool-router (fallback) dropped ${routed.dropped} tools this cycle ` +
        `(routedByIntent=${routed.routedByIntent}); advertised=${routed.tools.length}`,
      );
    }
    return this.ensurePlannedToolAdvertised(toLlmTools(routed.tools));
  }



  /**
   * Non-streaming provider call shared by the three stream-failure paths
   * (failed done-result, empty stream, mid-stream throw). Was three
   * byte-identical inline blocks — the flags reset existed in one twin but
   * not the others (the swallowed-fallback-answer P1). One definition now.
   */
  private async completeFallback(llmTools: LlmTool[]): Promise<ProviderResponse> {
    this.touchProgress();
    const response = await deadlineOr(
      aiApi.complete({
        companyId: this.ctx.companyId,
        messages: this.buildMessages(),
        tools: llmTools.length > 0 ? llmTools : undefined,
        temperature: 0.2,
        maxTokens: MAX_COMPLETION_TOKENS,
      }) as Promise<ProviderResponse | null>,
      90000,
      null,
      'complete-fallback',
    );
    if (!response) throw new Error('مهلة 90 ثانية — المزوّد لم يرد على المسار غير المتدفق');
    this.touchProgress();
    return response;
  }

  /**
   * Streaming stage: opens the provider stream behind a placeholder bubble,
   * drains it (manual next() so the done-value is captured), and falls back
   * to completeFallback() on every failure shape. Never throws for provider
   * failures — they become an honest non-streaming response instead.
   */
  private async drainStreaming(llmTools: LlmTool[]): Promise<StreamOutcome> {
    let response: ProviderResponse;
    let streamingId: string | null = null;
    // Tracks whether the streaming placeholder received real text content.
    // If so, the placeholder IS the final assistant bubble — adding a second
    // message below would render the same text twice.
    let streamedContent = false;
    let contentAcc = '';

    try {
      traceSend('stream-start');
      const streamGen = aiApi.startStream({
        companyId: this.ctx.companyId,
        messages: this.buildMessages(),
        tools: llmTools.length > 0 ? llmTools : undefined,
        temperature: 0.2,
        maxTokens: MAX_COMPLETION_TOKENS,
      });

      // Add a streaming placeholder so the user sees content appear
      streamingId = this.store().addMessage({
        role: 'assistant',
        kind: 'text',
        content: '',
      });

      const chunks: LlmStreamChunk[] = [];
      // Incremental accumulation + rAF-throttled flushes: re-joining every
      // chunk was O(n²) and each chunk triggered a full message-list render.
      const sid = streamingId;
      let flushScheduled = false;
      const scheduleFlush = () => {
        if (flushScheduled) return;
        flushScheduled = true;
        const run = () => {
          flushScheduled = false;
          this.store().updateMessageContent(sid, stripImitationToolBlocks(contentAcc));
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
        else setTimeout(run, 16);
      };

      // Stream watchdog: race the drain against a hard ceiling. A stuck
      // `for await` (lost done-event, dead IPC, hung provider) can NOT be
      // freed by generator.return() — a pending next() stays pending — so
      // the timed-out drain is ABANDONED, not awaited. Its late settlement,
      // if any, only touches the placeholder id + local array: harmless
      // after we fall through to the complete() fallback below.
      // Returns 'stopped' when the user pressed stop mid-stream.
      //
      // P1 fix: the loop is driven with manual next() (not `for await`)
      // so the generator's DONE VALUE is captured. The main process ends
      // an aborted stream with {success:false, error} (90s provider abort,
      // timeouts) — `for await` silently discarded that value, so a
      // half-delivered report became a successful final response with
      // finishReason:null. Now a failed done-result routes to the honest
      // complete() fallback instead of presenting truncation as success.
      // Holder object (not a captured `let`): TS keeps a `= null`
      // initializer narrowing across closures, which would make the check
      // below "unreachable" (never). Property narrowing is reset by the
      // `await Promise.race` below, so the declared type applies there.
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
          if (this.abortRequested) {
            this.abortRequested = false;
            // Drain the generator so its cleanup (listener removal) runs.
            void streamGen.return?.({ success: false, error: 'stopped' }).catch(() => {});
            if (streamedContent && streamingId) {
              this.store().updateMessageContent(streamingId, stripImitationToolBlocks(contentAcc));
            }
            return 'stopped';
          }
          chunks.push(chunk);
          this.touchProgress();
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
        this.store().addMessage({
          role: 'assistant',
          kind: 'text',
          content: '⏹️ أوقفت التوليد بطلبك — المحتوى أعلاه جزئي.',
        });
        return { outcome: 'stopped' };
      }

      // P1 (paired with the drain fix above): a failed done-result means
      // the provider aborted mid-report (timeout/overload) — the partial
      // chunks must NOT be presented as a complete success. Route to the
      // honest non-streaming fallback; the transient-retry below still
      // applies to its error text.
      if (streamDoneBox.result && !streamDoneBox.result.success) {
        if (streamingId) {
          this.store().removeMessage(streamingId);
        }
        this.touchProgress();
        // The failed stream's partial text died with its placeholder: reset
        // the streaming flags so the fallback below renders its FRESH
        // content as a NEW bubble instead of updating the removed one
        // (which would silently swallow the answer).
        streamingId = null;
        streamedContent = false;
        contentAcc = '';
        response = await this.completeFallback(llmTools);
      } else if (chunks.length > 0) {
        response = { success: true, data: reconstructResponseFromChunks(chunks) };
      } else {
        // Empty stream — fall back to non-streaming, remove placeholder
        this.store().removeMessage(streamingId);
        this.touchProgress();
        response = await this.completeFallback(llmTools);
      }
    } catch {
      // Streaming failed — remove placeholder, fall back to non-streaming.
      // P1 fix: reset the streaming flags here exactly like the failed-done
      // path above — otherwise the complete() answer below is written into
      // the REMOVED placeholder (streamedContent && streamingId stays true)
      // and the user never sees it.
      if (streamingId) {
        this.store().removeMessage(streamingId);
      }
      streamingId = null;
      streamedContent = false;
      contentAcc = '';
      this.touchProgress();
      // Never-throws contract (see method doc): if the fallback itself
      // fails, surface an honest failed response for runLoop's
      // transient-retry/error path instead of escaping drainStreaming.
      try {
        response = await this.completeFallback(llmTools);
      } catch (fallbackErr) {
        response = {
          success: false,
          error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
        };
      }
    }

    return { outcome: 'responded', response, streamingId, streamedContent };
  }

  /**
   * Append the assistant turn to history (with tool_calls if present) and
   * drop a text-less streaming placeholder — the text branch below reuses
   * it for the final sanitized content, the toolCalls branch never renders
   * text so the empty bubble must not linger.
   */
  private recordAssistantTurn(data: LlmCompletionData, streamingId: string | null, streamedContent: boolean): void {
    // Token metering (B2): EVERY provider round-trip funnels through here.
    // Phase-2: when the provider omits usage, fall back to a local estimate
    // (windowed history serialized + reply text) so the session budget can
    // actually fire instead of metering silent zeroes forever.
    const reported = data.usage && ((data.usage.total_tokens ?? 0) > 0 || (data.usage.prompt_tokens ?? 0) > 0 || (data.usage.completion_tokens ?? 0) > 0)
      ? data.usage
      : estimatedRawUsage(
          JSON.stringify(this.windowedHistory()),
          JSON.stringify(data.content ?? '') + JSON.stringify(data.toolCalls ?? []),
        );
    this.sendUsage = addUsage(this.sendUsage, reported);
    this.sessionUsage = addUsage(this.sessionUsage, reported);
    // 80% notice — once per session, as a visible assistant bubble (honest
    // and testable; toasts are a UI-layer concern the engine must not own).
    if (!this.budgetWarned && checkBudget(this.sessionUsage.totalTokens, this.sessionTokenBudget) === 'warn') {
      this.budgetWarned = true;
      this.store().addMessage({
        role: 'assistant',
        kind: 'text',
        content: `⚠️ استهلكت هذه الجلسة ${formatUsage(this.sessionUsage)} (80% من الميزانية) — أكمل طلبك الحالي ثم ابدأ جلسة جديدة عند الحاجة.`,
      });
    }
    // Append assistant message to history (with tool_calls if present).
    // Content is sanitized so hallucinated [تم تنفيذ: ...] / [TOOL_RESULT: ...]
    // imitation blocks never re-enter the LLM context as assistant text.
    const assistantMsg: LlmMessage = {
      role: 'assistant',
      content: data.content ? stripImitationToolBlocks(data.content) : null,
    };
    if (data.toolCalls.length > 0) {
      assistantMsg.tool_calls = data.toolCalls.map((tc) => {
        // Only preserve EXTRA props from tc.function (e.g. Gemini's thought_signature).
        // Do NOT spread name/arguments from tc.function because they would override
        // the top-level values and could desync from parsed arguments.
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
    this.history.push(assistantMsg);

    // A streaming placeholder with no text content would linger as an
    // empty bubble whenever the reply carries only tool calls (the
    // toolCalls branch below never renders text). Remove it here; the
    // text branch reuses it for the final sanitized content.
    if (streamingId && !streamedContent) {
      this.store().removeMessage(streamingId);
    }
  }

  /**
   * Final-text branch: anti-fabrication guards, then render into the
   * placeholder bubble (when streaming already displayed the content) or a
   * new bubble. Caller returns after this — the loop never continues past
   * a final answer.
   */
  private async finalizeText(data: LlmCompletionData, streamingId: string | null, streamedContent: boolean): Promise<void> {
    const raw = data.content ?? '';
    if (!raw) {
      // Empty streamed placeholder would linger otherwise
      if (streamedContent && streamingId) this.store().removeMessage(streamingId);
      return;
    }

    // ── Anti-fabrication guard ────────────────────────────────────
    // A final reply must never CLAIM a business action (document
    // created/posted, voucher paid…) unless a write tool ACTUALLY
    // executed during this request. Models drifting off the tool loop
    // imitate earlier success summaries with invented document numbers —
    // those replies are removed and the model is forced to either call
    // the real tool or honestly say nothing was done.
    //
    // P1 fix: the guard used to be scoped to THIS send only — an honest
    // follow-up summary ("أنشأت PV-000123 وهو مرحّل") after a REAL write
    // in an earlier turn was deleted as "fabrication" and the model was
    // told its true statement was a lie, pressuring it to RE-EXECUTE
    // (duplicate document). Before correcting, cross-check the claimed
    // document number against successful write tool results already in
    // history — a claim matching real evidence passes through.
    if (this.successfulWritesThisSend.size === 0 && claimsBusinessAction(raw) && !this.claimMatchesExecutedWrite(raw)) {
      await this.correctFabricatedReply(streamingId, streamedContent);
      return;
    }
    // ── Global-completion guard (session 2026-09-24) ────────────────
    // "تم إنجاز كافة المهام" مع بنود فاشلة في جدول السجل = كذب بالإغفال
    // حتى لو بعض البنود نُفذت فعلاً (دليل جزئي لا يبرر "كافة"). يُصحح
    // بذكر الفاشل بأسمائه ليعرضه النموذج ويقترح إصلاحه بدل دفنه.
    // Phase-0 fix: the old `size === 0` gate disabled this guard exactly
    // in the partial-success case it exists for. Now: failed ledger items
    // ALWAYS trip it; with a clean ledger it trips only when no write
    // actually executed this send and no executed write backs the claim.
    if (claimsGlobalCompletion(raw)) {
      const failedNames = this.ledger.getFailedTaskNames(6);
      if (failedNames.length > 0 || (this.successfulWritesThisSend.size === 0 && !this.claimMatchesExecutedWrite(raw))) {
        const extra = failedNames.length > 0
          ? ` بنود ما زالت فاشلة في هذه الجلسة (من جدول المهام): ${failedNames.join('؛ ')} — اذكرها صراحة واسأل المستخدم عن إصلاحها، ولا تدّعِ اكتمالها أبداً.`
          : '';
        await this.correctFabricatedReply(streamingId, streamedContent, extra);
        return;
      }
    }
    // Silent stripping of imitation blocks also hides failed attempts:
    // if the model emitted textual fake tool-calls, correct it too.
    if (stripImitationToolBlocks(raw) !== raw && this.successfulWritesThisSend.size === 0) {
      await this.correctFabricatedReply(streamingId, streamedContent);
      return;
    }

    // ── JEV draft guard (J2) — check LLM reply for reflected injection ──
    // Best-effort, never blocks — flags only. Runs in parallel with render.
    try {
      const draftGuard = await deadlineOr(
        jevGuardCheck(this.ctx.companyId, raw.slice(0, 4000)),
        1500, null, 'jev-guard-draft',
      );
      if (draftGuard?.jevUsed && draftGuard.verdict === 'block') {
        console.warn('[ai][jev] draft guard block', draftGuard.scores);
        // Don't display raw — show sanitized + warning
        const sanitized = stripImitationToolBlocks(raw).slice(0, 6000);
        const warn = '⚠️ تم تنقيح الرد تلقائياً: احتوى على محتوى غير آمن وتمت إزالته.';
        const safe = `${sanitized}\n\n${warn}`;
        if (streamedContent && streamingId) this.store().updateMessageContent(streamingId, safe);
        else this.store().addMessage({ role: 'assistant', kind: 'text', content: safe });
        return;
      }
    } catch { /* guard best-effort */ }

    const cleaned = stripImitationToolBlocks(raw);
    if (streamedContent && streamingId) {
      // Streaming already displayed this content in the placeholder
      // bubble — update it with the final sanitized text instead of
      // adding a duplicate message (fixes duplicated assistant replies).
      this.store().updateMessageContent(streamingId, cleaned);
    } else {
      this.store().addMessage({
        role: 'assistant',
        kind: 'text',
        content: cleaned,
      });
    }
  }

  /**
   * Tool-calls branch: classify read vs write (fail-closed), execute reads
   * in parallel with guided failures, then card writes and STOP.
   * Returns true when the loop should CONTINUE (only reads ran),
   * false when it must stop (epoch aborted, writes exhausted/pending).
   */
  private async runToolCalls(toolCalls: LlmCompletionData['toolCalls'], myEpoch: number): Promise<boolean> {
    // Separate read vs write tool calls.
    // FAIL-CLOSED: only tools that are registered AND explicitly 'read'
    // take the silent path. Unknown names (model hallucination) default to
    // WRITE so they always require user confirmation instead of executing
    // unattended.
    const readCalls: typeof toolCalls = [];
    const writeCalls: typeof toolCalls = [];

    for (const tc of toolCalls) {
      // Adaptive expansion: a registered tool the model called but the
      // router didn't advertise joins the next iteration's set — routing
      // mistakes cost one turn, not a failure.
      if (resolveTool(tc.name)) this.extraAdvertisedTools.add(tc.name);
      const tool = resolveTool(tc.name);
      if (tool && tool.dangerLevel === 'read') {
        readCalls.push(tc);
      } else {
        writeCalls.push(tc);
      }
    }

    // Execute read tools in parallel (they're independent — no shared state)
    // READ-LOOP GUARD: the same read/search tool with the SAME args executed
    // twice in one stretch with NO successful write in between is a loop —
    // session 2026-09-14 burned 15 identical searches for "كنافة" until
    // MAX_ITERATIONS killed the request. The second identical call gets a
    // nudge instead of execution. The write counter resets the guard after
    // any successful write, so a legitimate re-read after changed data
    // (search → payment → re-search for the fresh balance) still executes.
    const dedupedReads: Array<{ tc: LlmCompletionData['toolCalls'][number]; cached?: string }> = [];
    for (const tc of readCalls) {
      // Phase 1: normalized dedup key — a spelling-variant re-search
      // ("شركه" after "شركة") hits the guard instead of a fresh 200-row fetch.
      const key = readAttemptKeyFn(tc.name, tc.arguments);
      const entry = this.readCallCache.get(key);
      if (entry && entry.sinceWrite === this.writeCounter) {
        dedupedReads.push({
          tc,
          cached:
            '🔁 كررت نفس الاستدعاء بنفس المعطيات دون أي عملية كتابة بينهما — النتيجة السابقة في سياق المحادثة صالحة. إن كان الكيان غير موجود فأخبر المستخدم بذلك واسأله "أتريد إنشاءه؟"، ولا تكرر البحث — أكمل الجزء الممكن من الطلب أو اقترح الخطوة التالية.',
        });
        continue;
      }
      this.readCallCache.set(key, { sinceWrite: this.writeCounter });
      dedupedReads.push({ tc });
    }

    // Batch-Await للأدوات القرائية: الاستدعاء المطابق المخبأ لا يُنفَّذ —
    // النتيجة السابقة صالحة والنموذج يحصل على النديج كنتيجة أداة.
    const executed = await Promise.all(
      dedupedReads
        .filter((r) => !r.cached)
        .map(async ({ tc }) => ({ tc, outcome: await executeToolCall(tc.name, tc.arguments, this.ctx) })),
    );
    const readOutcomes = dedupedReads.map(({ tc, cached }) =>
      cached
        ? { tc, outcome: { ok: false as const, error: cached, errorClass: undefined } }
        : (executed.find((e) => e.tc === tc) as { tc: typeof tc; outcome: Awaited<ReturnType<typeof executeToolCall>> }),
    );
    if (myEpoch !== this.recoveryCount) return false;
    this.touchProgress();

    // Zero-result synthesis: several searches with NO results in one stretch
    // means the model is hunting an entity that does not exist. From the
    // third empty search on, every read result carries a FORCED nudge to
    // stop searching, tell the user what is missing, and ask whether to
    // create it (the BOM/كنافة failure mode — 15 empty searches, no question).
    let zeroResultCount = 0;
    for (const { outcome } of readOutcomes) {
      const text = outcome.ok ? compactToolResultForLlm(outcome.result) : '';
      if (/❌ لا توجد نتائج|لا توجد نتائج|empty|0 نتيج/.test(text)) zeroResultCount++;
    }
    this.zeroResultSearches += zeroResultCount;

    for (const { tc, outcome } of readOutcomes) {
      const summary = outcome.ok ? summarizeResult(outcome.result) : (outcome.error ?? 'خطأ');
      const forced =
        this.zeroResultSearches >= 3 && outcome.ok
          ? '\n\n⚠️ توقفت عدة عمليات بحث بلا نتائج في هذا الطلب — توقف عن البحث الآن: أخبر المستخدم بالأسماء غير الموجودة واسأله "أتريد إنشاءها؟" ثم نفّذ الإنشاء عند موافقته، أو أكمل الجزء الممكن من الطلب. تكرار البحث لن يغير النتيجة.'
          : '';

      this.store().addMessage({
        role: 'assistant',
        kind: 'tool',
        content: '',
        toolCall: {
          callId: tc.id,
          toolName: tc.name,
          label: resolveTool(tc.name)?.labelAr ?? tc.name,
          args: tc.arguments,
          status: outcome.ok ? 'success' : 'error',
          dangerLevel: 'read',
          resultSummary: summary,
        },
      });

      // Failed reads reach the model WITH structured guidance (code + reason
      // + fixHint) so it explains the failure and proposes the next step
      // instead of parroting the raw error string.
      this.history.push({
        role: 'tool',
        content: outcome.ok
          ? compactToolResultForLlm(outcome.result) + forced
          : `خطأ: ${outcome.error}${outcome.errorClass ? `\n${renderErrorGuidance(outcome.errorClass)}` : ''}`,
        tool_call_id: tc.id,
      });

      // Tool discovery (app.find_tools): the model explicitly asked for
      // these tools — their names ride adaptive expansion into the NEXT
      // cycle (the result also carries full schemas, so even a cap-sliced
      // name is callable knowledge, not a dead end).
      if (outcome.ok && tc.name === 'app.find_tools') {
        for (const name of discoveredToolNamesFromResult(outcome.result)) {
          if (resolveTool(name)) this.extraAdvertisedTools.add(name);
        }
      }
    }

    // Every finished tool call is forward progress (matters to the stall
    // watchdog: a long chain of slow-but-completing tools must not look
    // wedged).
    this.touchProgress();

    // Handle write tools → emit confirmation cards and STOP loop.
    // IDENTICAL-RETRY GUARD: a write that already failed this send with the
    // SAME arguments gets no more confirmation cards — the model is stuck in
    // a loop (approve → fail → re-issue verbatim). Surface honest errors and
    // stop instead of asking the user to approve the doomed call again.
    if (writeCalls.length > 0) {
      this.pendingWriteCalls = [];
      const exhausted: Array<{ callId: string; name: string; error: string }> = [];
      const confirmable: typeof writeCalls = [];

      for (const tc of writeCalls) {
        const key = ChatEngine.writeAttemptKey(tc.name, tc.arguments);
        const failures = this.failedWriteAttempts.get(key) ?? 0;
        if (failures >= WRITE_RETRY_LIMIT) {
          exhausted.push({
            callId: tc.id,
            name: tc.name,
            error: `توقف تلقائي: استدعاء ${tc.name} بنفس المعطيات فشل ${failures} مرات — لن يُطلب موافقتك مجدداً على نفس العملية. عدّل المعطيات أو نفّذها من الشاشة مباشرة.`,
          });
        } else {
          confirmable.push(tc);
        }
      }

      for (const ex of exhausted) {
        // P1 fix: push the error with the REAL tool_call_id. The old code
        // minted a synthetic `exhausted-<ts>` id that matches NOTHING in
        // the partner assistant(tool_calls) message — providers reject the
        // orphan pair with a 400 on every subsequent request (the guard
        // designed to SAVE the session killed it instead). Insert right
        // after the partner like every other tool result.
        this.pushToolResultAfterPartner(ex.callId, `خطأ: ${ex.error}`);
        this.store().addMessage({
          role: 'assistant',
          kind: 'error',
          content: ex.error,
        });
      }

      if (confirmable.length === 0) {
        // Every write is a verbatim retry of a failed call — stop here with
        // an honest summary instead of looping back into the LLM.
        return false;
      }

      // Session-executed guard (live 2026-10-02): a singleton write
      // identical (tool + stable args) to an already-executed batch item is
      // a DUPLICATE document, not a new operation (PINV-0004 duplicated
      // PINV-0001 this way: batch failed, model re-issued items one by one,
      // batch status still said "failed"). Refuse BEFORE any confirmation
      // card — approving it would mint the duplicate.
      const fresh: typeof confirmable = [];
      for (const tc of confirmable) {
        let alreadyDone = false;
        try {
          alreadyDone = this.ledger.hasCompletedKey(buildIdempotencyKey(tc.name, tc.arguments));
        } catch {
          alreadyDone = false;
        }
        if (alreadyDone) {
          const msg = `نُفذت هذه العملية فعلاً في هذه الجلسة بنفس المعطيات (${tc.name}) — إنشاؤها مجدداً سيكرر المستند. إن أردت تكراراً مقصوداً غيّر بياناً مميزاً (التاريخ/المرجع) ثم أعد.`;
          this.pushToolResultAfterPartner(tc.id, `خطأ: ${msg}`);
          this.store().addMessage({ role: 'assistant', kind: 'error', content: msg });
        } else {
          fresh.push(tc);
        }
      }
      if (fresh.length === 0) return false;
      confirmable.length = 0;
      confirmable.push(...fresh);

      const postingChecks = new Map<string, Awaited<ReturnType<typeof checkJevPostingTool>>>();
      await Promise.all(confirmable.map(async (tc) => {
        const tool = resolveTool(tc.name);
        postingChecks.set(
          tc.id,
          await checkJevPostingTool(this.ctx.companyId, tc.name, tool, tc.arguments),
        );
      }));
      // Phase-2 epoch guard: a watchdog recovery during the posting checks
      // must not resurrect stale confirmation cards into the new session.
      if (myEpoch !== this.recoveryCount) return false;

      for (const tc of confirmable) {
        if (myEpoch !== this.recoveryCount) return false;
        const tool = resolveTool(tc.name);
        const postingCheck = postingChecks.get(tc.id);
        const baseSummary = await Promise.resolve(tool?.summarizeArgs?.(tc.arguments, this.ctx)).catch(() => undefined);
        if (postingCheck && isPostingGuardBlocked(postingCheck.result)) {
          const reason = `تم منع التنفيذ بواسطة JEV: ${postingCheck.result.reason}`;
          const badge = postingBadge(postingCheck.result);
          this.pushToolResultAfterPartner(tc.id, `خطأ: ${reason}`);
          this.store().addMessage({
            role: 'assistant',
            kind: 'tool',
            content: '',
            toolCall: {
              callId: tc.id,
              toolName: tc.name,
              label: tool?.labelAr ?? tc.name,
              args: tc.arguments,
              argsSummary: [baseSummary, badge || reason].filter(Boolean).join(' — '),
              status: 'error',
              dangerLevel: 'write',
              resultSummary: reason,
            },
          });
          const key = ChatEngine.writeAttemptKey(tc.name, tc.arguments);
          this.failedWriteAttempts.set(key, (this.failedWriteAttempts.get(key) ?? 0) + 1);
          continue;
        }

        const badge = postingCheck ? postingBadge(postingCheck.result) : '';
        const pending: PendingToolCall = {
          callId: tc.id,
          toolName: tc.name,
          label: tool?.labelAr ?? tc.name,
          args: tc.arguments,
          argsSummary: [baseSummary, badge].filter(Boolean).join(' — '),
          status: 'pending-confirmation',
          dangerLevel: 'write',
          ...(tc.function?.thought_signature ? { thoughtSignature: String(tc.function.thought_signature) } : {}),
        };
        this.pendingWriteCalls.push(pending);

        const messageId = this.store().addMessage({
          role: 'assistant',
          kind: 'tool',
          content: '',
          toolCall: pending,
        });

        void resolveArgsForCard(tc.arguments, this.ctx).then((labels) => {
          // Phase-2 epoch guard: labels resolving after a recovery belong
          // to a dead session — never mutate its cards.
          if (myEpoch !== this.recoveryCount) return;
          if (labels.length === 0) return;
          this.store().updateToolCall(messageId, {
            argsSummary: [pending.argsSummary, ...labels].filter(Boolean).join(' — '),
          });
        }).catch(() => { /* best-effort enrichment */ });
      }

      // Stop loop — waiting for user confirmation
      return false;
    }

    // Reads only — the loop continues.
    return true;
  }

  async runLoop(): Promise<void> {
    // Orphaned work from before a watchdog recovery must die quietly —
    // its results belong to a session the UI already moved past.
    const myEpoch = this.recoveryCount;
    // One transient-failure retry per stretch (reset on success): 429/503/529
    // or a lost stream get a single backoff retry, not an error dead-end.
    let retriedOnce = false;
    while (this.iterationCount < MAX_ITERATIONS) {
      if (myEpoch !== this.recoveryCount) return;
      // User pressed stop between turns — end the loop gracefully.
      if (this.consumeAbort()) {
        this.emitStoppedNotice();
        return;
      }
      // Token budget (B2): stop BEFORE the next provider call — never cut a
      // turn mid-flight, and never fail silently. The cap counts settled
      // round-trips only (recordAssistantTurn), so this check is exact.
      if (checkBudget(this.sessionUsage.totalTokens, this.sessionTokenBudget) === 'exceeded') {
        this.store().addMessage({
          role: 'assistant',
          kind: 'error',
          content: `⏹️ تجاوزت هذه الجلسة ميزانية الـ tokens (${formatUsage(this.sessionUsage)}) — توقفت قبل طلب جديد. ما نُفِّذ فعلاً محفوظ في البطاقات أعلاه؛ ابدأ جلسة جديدة للمتابعة.`,
        });
        return;
      }

      this.iterationCount++;
      this.touchProgress();

      const llmTools = await this.routeCycleToolsAsync();
      this.touchProgress();
      const stream = await this.drainStreaming(llmTools);
      this.touchProgress();
      if (stream.outcome === 'stopped') return;
      const { response: firstResponse, streamingId, streamedContent } = stream;

      // A watchdog recovery happened while the provider call was in flight —
      // drop its results instead of writing them over the recovered state.
      if (myEpoch !== this.recoveryCount) return;

      // ── Transient-provider retry (once) ─────────────────────────────
      // 429 (quota) / 503 / 529 (provider overload) / a lost stream are
      // TEMPORARY: one backoff retry recovers most of them instead of
      // dumping a dead-end error on the user. Anything else (auth, model,
      // validation) fails fast — retrying it would only burn quota.
      const response = firstResponse;
      if (!response.success || !response.data) {
        const errText = String(response.error ?? '');
        const transient = isTransientProviderError(errText);
        if (transient && !retriedOnce) {
          retriedOnce = true;
          traceSend('transient-retry');
          this.store().addMessage({
            role: 'assistant',
            kind: 'text',
            content: '⏳ ازدحام مؤقت لدى المزوّد — إعادة محاولة واحدة بعد 15 ثانية… (حالة الدفعة إن وُجدت محفوظة)',
          });
          await new Promise((r) => setTimeout(r, TRANSIENT_RETRY_DELAY_MS));
          if (myEpoch !== this.recoveryCount) return;
          this.iterationCount--; // this turn did not consume an iteration
          continue;
        }
        this.store().addMessage({
          role: 'assistant',
          kind: 'error',
          content: response.error ?? 'فشل الاتصال بمزود الذكاء الاصطناعي',
        });
        return;
      }
      // A successful response resets the one-shot retry budget for the NEXT
      // transient failure later in the same conversation.
      retriedOnce = false;

      const data = response.data;
      this.recordAssistantTurn(data, streamingId, streamedContent);

      // If no tool calls → final text response
      if (data.toolCalls.length === 0) {
        await this.finalizeText(data, streamingId, streamedContent);
        return;
      }

      // Tool calls → execute reads, card writes. False = stop the loop
      // (epoch aborted, all writes exhausted, or confirmation pending).
      if (!(await this.runToolCalls(data.toolCalls, myEpoch))) return;

      // If only read tools ran, loop continues (LLM may respond with more text).
      // When the provider did not emit a thought_signature, buildMessages()
      // flattens the tool_call/tool-result pairs into assistant text turns so
      // providers that require thought_signature on every tool_call (Gemini)
      // don't reject the follow-up request. MAX_ITERATIONS guards against
      // infinite tool-call loops.

    }

    // Safety: max iterations reached — batch-aware honest notice.
    this.emitMaxIterationsNotice();
  }

  /** Honest partial-output notice when the user stops between iterations. */
  private emitStoppedNotice(): void {
    this.store().addMessage({
      role: 'assistant',
      kind: 'text',
      content: '⏹️ أوقفت التنفيذ بطلبك. ما نُفِّذ فعلاً يظهر في بطاقات الأدوات أعلاه فقط.',
    });
  }

  /**
   * Honest max-iterations notice — batch-aware. Session 2026-09-14 showed
   * the scary generic message ("جرّب تقسيم الطلب") while a batch was STILL
   * running in the background and would complete: the user was misled into
   * thinking data was lost. When a batch is active the notice says so;
   * otherwise it points at what landed and the resume path.
   */
  private emitMaxIterationsNotice(): void {
    const content = isAnyBatchActive()
      ? '⏳ توقفت خطوات الرد بعد الحد الأقصى، لكن الدفعة ما زالت تعمل خلفياً وستكتمل تلقائياً — تقدمها يظهر على بطاقة الدفعة، ولا شيء مفقود.'
      : '⏳ توقفت خطوات الرد بعد الحد الأقصى لخطوات التنفيذ. ما نُفِّذ فعلاً يظهر في بطاقات الأدوات أعلاه — قل "تابع" لإكمال بقية الطلب (السجل يحفظ ما تم وما تبقى).';
    this.store().addMessage({ role: 'assistant', kind: 'text', content });
  }
}

// Result-card rendering lives in ./resultCards (D-phase decomposition);
// re-exported so existing importers keep working untouched.
export { summarizeResult } from './resultCards';

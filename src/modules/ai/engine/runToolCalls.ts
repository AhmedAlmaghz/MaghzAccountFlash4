/**
 * runToolCalls — the tool-calls branch of the agent loop (Phase-20
 * extraction from chatEngine.runToolCalls).
 *
 * Classifies calls fail-closed (registered + explicitly 'read' takes
 * the silent path; everything else — including hallucinated names —
 * is a WRITE that always requires user confirmation), executes reads
 * in parallel behind the identical-read loop guard (same tool+args
 * with no successful write in between is nudged, not re-executed),
 * synthesizes the zero-result stop-searching nudge from the third
 * empty search on, surfaces structured guidance with failed reads,
 * expands adaptive tool discovery, then cards writes and STOPS:
 * identical-retry exhaustion and the session-executed duplicate guard
 * refuse BEFORE any confirmation card, the JEV posting check runs
 * before cards are minted, and card label enrichment resolves
 * best-effort under the epoch guard.
 *
 * Returns true when the loop should CONTINUE (only reads ran), false
 * when it must stop (epoch aborted, writes exhausted/pending).
 * Engine coupling arrives via deps (history/store/ledger/caches);
 * tool execution, routing registry reads, posting checks, and card
 * resolvers are imported directly (mockable).
 */
import { executeToolCall, resolveTool } from './toolExecutor';
import { readAttemptKey, writeAttemptKey, WRITE_RETRY_LIMIT, withBadge } from './confirmations';
import { compactToolResultForLlm, summarizeResult } from './resultCards';
import { deriveReportData } from './reportData';
import { renderErrorGuidance } from './errorTaxonomy';
import { discoveredToolNamesFromResult } from '../tools/navigationTools';
import { checkJevPostingTool, isPostingGuardBlocked, postingBadge } from '../jev/jevPostingGuard';
import { resolveArgsForCard, resolveBatchPlanForCard } from './cardResolvers';
import { buildIdempotencyKey } from './batchQueue';
import { preflightResumeBatch } from '../api/batch';
import { isPostingToolName, isPostingTool, POST_BLOCKED_MESSAGE } from './postGate';
import type { TaskLedger } from './taskLedger';
import type { ChatMessage, LlmCompletionData, LlmMessage, PendingToolCall, ToolContext } from '../types';

export interface ToolCallsDeps {
  companyId: string;
  ctx: ToolContext;
  /** Current recovery generation (fresh read at every check). */
  currentEpoch: () => number;
  touchProgress: () => void;
  /** Adaptive expansion: remember a called tool for the next cycle. */
  advertiseToolName: (name: string) => void;
  getReadCacheEntry: (key: string) => { sinceWrite: number; resultText?: string; dupCount?: number } | undefined;
  setReadCacheEntry: (key: string, sinceWrite: number, resultText?: string, dupCount?: number) => void;
  writeCounter: () => number;
  /** Fold a zero-result batch into the streak counter; returns the new total. */
  addZeroResultSearches: (n: number) => number;
  pushHistory: (msg: LlmMessage) => void;
  pushToolResultAfterPartner: (callId: string, content: string) => void;
  addMessage: (msg: Omit<ChatMessage, 'id' | 'createdAt'>) => string;
  updateToolCall: (messageId: string, patch: Partial<PendingToolCall>) => void;
  failedWriteAttemptCount: (key: string) => number;
  registerFailedWriteAttempt: (key: string) => void;
  clearPendingWriteCalls: () => void;
  pushPendingWriteCall: (pending: PendingToolCall) => void;
  ledger: TaskLedger;
}

export async function runToolCallsStage(
  deps: ToolCallsDeps,
  toolCalls: LlmCompletionData['toolCalls'],
  myEpoch: number,
): Promise<boolean> {
  // Phase-23 truncated-call refusal: a call whose argument JSON was cut
  // off by the provider output ceiling carries {} — executing/card­ing it
  // silently drops the un-emitted remainder (the classic "executed part,
  // forgot the rest"). Refuse each such call with an actionable
  // tool-result and keep the loop alive so the model re-emits in smaller
  // chunks (draft appends). Valid sibling calls still proceed normally.
  const viableCalls = toolCalls.filter((tc) => !tc.argsTruncated);
  for (const tc of toolCalls) {
    if (!tc.argsTruncated) continue;
    deps.pushToolResultAfterPartner(
      tc.id,
      `⛔ استدعاء "${tc.name}" بُتر أثناء الإخراج (تجاوز سقف إنتاج النموذج) فلم يُنفَّذ منه شيء ووسائطه غير مكتملة. أعد الإرسال بأجزاء أصغر: للقوائم الطويلة افتح مسودة بـ ai.plan_batch ثم ألحق بـ ai.append_batch (≤40 عنصراً في الاستدعاء) واعتمد بـ ai.commit_batch في النهاية — ولا تحشر القائمة كلها في استدعاء واحد.`,
    );
  }
  if (toolCalls.length > 0 && viableCalls.length === 0) {
    deps.touchProgress();
    return true; // loop continues — the model re-emits chunked
  }

  // POST GATE (2026-12-10): posting tools are refused BEFORE any card
  // unless the user's originating text explicitly asked to post
  // (ctx.postRequested, stamped by the engine — see postGate.ts). The
  // refusal is a tool result, not a card: the model learns immediately
  // to create drafts instead. Composite create+post wizards are posting
  // tools too (name pattern), and ai.enqueue_batch carrying posting
  // items is refused whole (drafts-only alternative is spelled out).
  const postBlockedCalls = viableCalls.filter((tc) => {
    if (deps.ctx.postRequested) return false;
    if (isPostingToolName(tc.name)) return true;
    if (tc.name === 'ai.enqueue_batch') {
      const items = Array.isArray(tc.arguments?.items) ? (tc.arguments.items as Array<Record<string, unknown>>) : [];
      // A batch item's own definition decides — never the item's name alone.
      return items.some((it) => {
        const itemTool = resolveTool(String(it?.tool ?? it?.type ?? it?.action ?? ''));
        return isPostingTool(itemTool) || isPostingToolName(String(it?.tool ?? it?.type ?? it?.action ?? ''));
      });
    }
    return isPostingTool(resolveTool(tc.name));
  });
  for (const tc of postBlockedCalls) {
    deps.pushToolResultAfterPartner(tc.id, POST_BLOCKED_MESSAGE);
  }
  const gatedCalls = viableCalls.filter((tc) => !postBlockedCalls.includes(tc));
  if (toolCalls.length > 0 && gatedCalls.length === 0) {
    deps.touchProgress();
    return true; // loop continues — the model re-emits draft-only calls
  }

  // Separate read vs write tool calls.
  // FAIL-CLOSED: only tools that are registered AND explicitly 'read'
  // take the silent path. Unknown names (model hallucination) default
  // to WRITE so they always require user confirmation instead of
  // executing unattended.
  const readCalls: typeof toolCalls = [];
  const writeCalls: typeof toolCalls = [];

  for (const tc of gatedCalls) {
    // Adaptive expansion: a registered tool the model called but the
    // router didn't advertise joins the next iteration's set — routing
    // mistakes cost one turn, not a failure.
    if (resolveTool(tc.name)) deps.advertiseToolName(tc.name);
    const tool = resolveTool(tc.name);
    if (tool && tool.dangerLevel === 'read') {
      readCalls.push(tc);
    } else {
      writeCalls.push(tc);
    }
  }

  // Execute read tools in parallel (they're independent — no shared state).
  // READ-LOOP GUARD: the same read/search tool with the SAME args executed
  // twice in one stretch with NO successful write in between is a loop.
  // The write counter resets the guard after any successful write, so a
  // legitimate re-read after changed data still executes.
  const dedupedReads: Array<{ tc: LlmCompletionData['toolCalls'][number]; cachedText?: string; dup?: number }> = [];
  for (const tc of readCalls) {
    // Normalized dedup key — a spelling-variant re-search hits the
    // guard instead of a fresh fetch.
    const key = readAttemptKey(tc.name, tc.arguments);
    const entry = deps.getReadCacheEntry(key);
    if (entry && entry.sinceWrite === deps.writeCounter()) {
      // Limit escalation: when the cached result was itself truncated
      // (hasMore/truncated) and the model now asks for a larger limit, it is
      // legitimately fetching the REST of the results — replaying the small
      // sample told it "you already have the data" and bulk actions acted on
      // a subset. Bounded to 2 escalations so alternating limits cannot loop.
      const wantsMore =
        typeof tc.arguments?.limit === 'number'
        && !!entry.resultText
        && /"(?:hasMore|truncated)":true/.test(entry.resultText)
        && (entry.dupCount ?? 0) < 2;
      if (!wantsMore) {
        // REPLAY, don't error (live 2026-12-15): returning an error for a
        // duplicate read taught weak models to retry the same call forever
        // (75-step log). Replaying the stored result as success gives the
        // model its data AND a directive to move to the next step; dupCount
        // escalates the directive when it repeats anyway.
        const dup = (entry.dupCount ?? 0) + 1;
        const cachedText = entry.resultText
          ?? '🔁 كررت نفس الاستدعاء بنفس المعطيات دون أي عملية كتابة بينهما — النتيجة السابقة في سياق المحادثة صالحة. إن كان الكيان غير موجود فأخبر المستخدم بذلك واسأله "أتريد إنشاءه؟"، ولا تكرر البحث — أكمل الجزء الممكن من الطلب أو اقترح الخطوة التالية.';
        deps.setReadCacheEntry(key, entry.sinceWrite, entry.resultText, dup);
        dedupedReads.push({ tc, cachedText, dup });
        continue;
      }
      const escalatedDup = (entry.dupCount ?? 0) + 1;
      deps.setReadCacheEntry(key, deps.writeCounter(), entry.resultText, escalatedDup);
      dedupedReads.push({ tc, dup: escalatedDup });
      continue;
    }
    deps.setReadCacheEntry(key, deps.writeCounter());
    dedupedReads.push({ tc });
  }

  // The cached identical call is NOT re-executed — its stored result is
  // replayed as this call's tool result (see directive added below).
  const executed = await Promise.all(
    dedupedReads
      .filter((r) => !r.cachedText)
      .map(async ({ tc }) => ({ tc, outcome: await executeToolCall(tc.name, tc.arguments, deps.ctx) })),
  );
  const readOutcomes: Array<{
    tc: LlmCompletionData['toolCalls'][number];
    outcome?: Awaited<ReturnType<typeof executeToolCall>>;
    cachedText?: string;
    dup?: number;
  }> = dedupedReads.map(({ tc, cachedText, dup }) =>
    cachedText
      ? { tc, cachedText, dup }
      : { tc, outcome: (executed.find((e) => e.tc === tc) as { tc: typeof tc; outcome: Awaited<ReturnType<typeof executeToolCall>> }).outcome },
  );
  // Store compact result texts so a later identical read can replay them.
  for (const entry of readOutcomes) {
    if (entry.outcome?.ok) {
      deps.setReadCacheEntry(
        readAttemptKey(entry.tc.name, entry.tc.arguments),
        deps.writeCounter(),
        compactToolResultForLlm(entry.outcome.result),
        entry.dup ?? 0,
      );
    }
  }
  if (myEpoch !== deps.currentEpoch()) return false;
  deps.touchProgress();

  // Zero-result synthesis: several searches with NO results in one
  // stretch means the model is hunting an entity that does not exist.
  // From the third empty search on, every read result carries a
  // FORCED nudge to stop searching, tell the user what is missing,
  // and ask whether to create it.
  //
  // Phase-0 fix: the old regex `/❌ لا توجد نتائج|لا توجد نتائج|empty|0 نتيج/`
  // matched INSIDE any count ending in zero ("30 نتيجة" contains "0 نتيج")
  // and inside any English field containing "empty" (`isEmpty`, JSON keys) —
  // inflating the streak with a FORCED "stop searching" nudge on results that
  // were perfectly fine. Detection is now anchored to the shapes read tools
  // ACTUALLY emit:
  //   • `"matches":[]` / `"results":[]` / `"items":[]` / `"data":[]` / `"departments":[]`
  //     — the empty-array contract every search tool returns
  //   • `"totalMatches":0` / `"count":0` / `"total":0` — the explicit zero counts
  //   • `(?<!\d)0\s*نتائج?` — an Arabic zero count, never the tail of "30"
  //   • the two "no results" sentences, kept verbatim for browse-head hints
  // The bare `empty` token is gone — it was the noisiest term of all, and it
  // fired on `isEmpty`/`empty` appearing anywhere in a JSON payload.
  const ZERO_RESULT_RE =
    /(?:matches|results|items|data|departments|suggestions)"\s*:\s*\[\s*\]|"(?:totalMatches|count|total)"\s*:\s*0|❌\s*لا توجد نتائج|لا توجد نتائج|(?<!\d)0\s*نتائج?\b/;
  let zeroResultCount = 0;
  for (const { outcome, cachedText } of readOutcomes) {
    const text = outcome?.ok ? compactToolResultForLlm(outcome.result) : (cachedText ?? '');
    if (ZERO_RESULT_RE.test(text)) zeroResultCount++;
  }
  const zeroResultSearches = deps.addZeroResultSearches(zeroResultCount);

  for (const { tc, outcome, cachedText, dup } of readOutcomes) {
    const isReplay = !!cachedText;
    const summary = isReplay
      ? 'نتيجة مخزّنة من استدعاء سابق مطابق'
      : outcome?.ok ? summarizeResult(outcome.result) : (outcome?.error ?? 'خطأ');
    const replayDirective = isReplay
      ? ((dup ?? 1) >= 2
          ? `\n\n⛔ كررت نفس الاستدعاء ${dup} مرات — البيانات كاملة أمامك الآن ولن تتغير. الاستدعاء التالي يجب أن يكون خطوة تنفيذية مختلفة (أداة الكشف/التقرير التي تحتاجها أو عرض النتيجة للمستخدم) — تكرار هذا البحث لن يضيف شيئاً.`
          : '\n\n🔁 كررت نفس الاستدعاء بنفس المعطيات — هذه نتيجته المخزّنة وهي صالحة كاملة. لا تعيد هذا الاستدعاء؛ نفّذ الخطوة التالية من الطلب مباشرة بأداة مختلفة.')
      : '';
    const forced =
      zeroResultSearches >= 3 && (outcome?.ok || isReplay)
        ? '\n\n⚠️ توقفت عدة عمليات بحث بلا نتائج في هذا الطلب — توقف عن البحث الآن: أخبر المستخدم بالأسماء غير الموجودة واسأله "أتريد إنشاءها؟" ثم نفّذ الإنشاء عند موافقته، أو أكمل الجزء الممكن من الطلب. تكرار البحث لن يغير النتيجة.'
        : '';

    deps.addMessage({
      role: 'assistant',
      kind: 'tool',
      content: '',
      toolCall: {
        callId: tc.id,
        toolName: tc.name,
        label: resolveTool(tc.name)?.labelAr ?? tc.name,
        args: tc.arguments,
        status: (outcome?.ok || isReplay) ? 'success' : 'error',
        dangerLevel: 'read',
        resultSummary: summary,
        // Structured report payload (table + chart + per-reply print/PDF):
        // derived deterministically from the raw result so the card can
        // render real data instead of the truncated text summary.
        ...(outcome?.ok ? { report: deriveReportData(tc.name, outcome.result) ?? undefined } : {}),
      },
    });

    // Failed reads reach the model WITH structured guidance (code +
    // reason + fixHint) so it explains the failure and proposes the
    // next step instead of parroting the raw error string.
    deps.pushHistory({
      role: 'tool',
      content: isReplay
        ? cachedText! + replayDirective + forced
        : outcome?.ok
          ? compactToolResultForLlm(outcome.result) + forced
          : `خطأ: ${outcome?.error ?? 'خطأ'}${outcome?.errorClass ? `\n${renderErrorGuidance(outcome.errorClass)}` : ''}`,
      tool_call_id: tc.id,
    });

    // Tool discovery (app.find_tools): the model explicitly asked for
    // these tools — their names ride adaptive expansion into the NEXT
    // cycle.
    if (outcome?.ok && tc.name === 'app.find_tools') {
      for (const name of discoveredToolNamesFromResult(outcome.result)) {
        if (resolveTool(name)) deps.advertiseToolName(name);
      }
    }
  }

  // Every finished tool call is forward progress (matters to the stall
  // watchdog: a long chain of slow-but-completing tools must not look
  // wedged).
  deps.touchProgress();

  // Handle write tools → emit confirmation cards and STOP loop.
  // IDENTICAL-RETRY GUARD: a write that already failed this send with
  // the SAME arguments gets no more confirmation cards — surface
  // honest errors and stop instead of asking again.
  if (writeCalls.length > 0) {
    deps.clearPendingWriteCalls();
    const exhausted: Array<{ callId: string; name: string; error: string }> = [];
    const confirmable: typeof writeCalls = [];

    for (const tc of writeCalls) {
      const key = writeAttemptKey(tc.name, tc.arguments);
      const failures = deps.failedWriteAttemptCount(key);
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
      // Push the error with the REAL tool_call_id, inserted right
      // after the partner like every other tool result (a synthetic
      // id would orphan the pair and providers reject it forever).
      deps.pushToolResultAfterPartner(ex.callId, `خطأ: ${ex.error}`);
      deps.addMessage({
        role: 'assistant',
        kind: 'error',
        content: ex.error,
      });
    }

    if (confirmable.length === 0) {
      // Every write is a verbatim retry of a failed call — stop here
      // with an honest summary instead of looping back into the LLM.
      return false;
    }

    // Session-executed guard: a singleton write identical (tool +
    // stable args) to an already-executed batch item is a DUPLICATE
    // document, not a new operation. Refuse BEFORE any confirmation
    // card — approving it would mint the duplicate.
    const fresh: typeof confirmable = [];
    for (const tc of confirmable) {
      let alreadyDone = false;
      try {
        alreadyDone = deps.ledger.hasCompletedKey(buildIdempotencyKey(tc.name, tc.arguments));
      } catch {
        alreadyDone = false;
      }
      if (alreadyDone) {
        const msg = `نُفذت هذه العملية فعلاً في هذه الجلسة بنفس المعطيات (${tc.name}) — إنشاؤها مجدداً سيكرر المستند. إن أردت تكراراً مقصوداً غيّر بياناً مميزاً (التاريخ/المرجع) ثم أعد.`;
        deps.pushToolResultAfterPartner(tc.id, `خطأ: ${msg}`);
        deps.addMessage({ role: 'assistant', kind: 'error', content: msg });
      } else {
        fresh.push(tc);
      }
    }
    if (fresh.length === 0) return false;
    confirmable.length = 0;
    confirmable.push(...fresh);

    // Resume preflight: a confirmation card for ai.resume_batch must only
    // exist when the batch is ACTUALLY resumable. Previously the model could
    // mint phantom "resume" cards (or resume lists) for a missing/done/draft
    // batch — the user saw resume cards with nothing to resume. Refusals are
    // returned as a plain tool error so the model answers honestly instead.
    const resumableWrites: typeof confirmable = [];
    for (const tc of confirmable) {
      if (tc.name === 'ai.resume_batch') {
        const pre = await preflightResumeBatch(String(tc.arguments?.batchId ?? ''), {
          companyId: deps.companyId,
          userId: deps.ctx.userId,
        });
        if (!pre.resumable) {
          const msg = pre.reason || 'لا توجد دفعة قابلة للاستئناف — لا شيء لاستئنافه';
          deps.pushToolResultAfterPartner(tc.id, `خطأ: ${msg}`);
          deps.addMessage({ role: 'assistant', kind: 'error', content: msg });
          continue;
        }
      }
      resumableWrites.push(tc);
    }
    if (resumableWrites.length === 0) {
      // Every write was an invalid resume — keep the loop alive so the model
      // sees the honest refusal and replies, without any confirmation card.
      return true;
    }
    confirmable.length = 0;
    confirmable.push(...resumableWrites);

    const postingChecks = new Map<string, Awaited<ReturnType<typeof checkJevPostingTool>>>();
    await Promise.all(confirmable.map(async (tc) => {
      const tool = resolveTool(tc.name);
      postingChecks.set(
        tc.id,
        await checkJevPostingTool(deps.companyId, tc.name, tool, tc.arguments),
      );
    }));
    // Epoch guard: a watchdog recovery during the posting checks must
    // not resurrect stale confirmation cards into the new session.
    if (myEpoch !== deps.currentEpoch()) return false;

    for (const tc of confirmable) {
      if (myEpoch !== deps.currentEpoch()) return false;
      const tool = resolveTool(tc.name);
      const postingCheck = postingChecks.get(tc.id);
      const baseSummary = await Promise.resolve(tool?.summarizeArgs?.(tc.arguments, deps.ctx)).catch(() => undefined);
      if (postingCheck && isPostingGuardBlocked(postingCheck.result)) {
        const reason = `تم منع التنفيذ بواسطة JEV: ${postingCheck.result.reason}`;
        const badge = postingBadge(postingCheck.result);
        deps.pushToolResultAfterPartner(tc.id, `خطأ: ${reason}`);
        deps.addMessage({
          role: 'assistant',
          kind: 'tool',
          content: '',
          toolCall: {
            callId: tc.id,
            toolName: tc.name,
            label: tool?.labelAr ?? tc.name,
            args: tc.arguments,
            argsSummary: withBadge(baseSummary, badge || reason),
            status: 'error',
            dangerLevel: tool?.dangerLevel ?? 'write',
            resultSummary: reason,
          },
        });
        deps.registerFailedWriteAttempt(writeAttemptKey(tc.name, tc.arguments));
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
        dangerLevel: tool?.dangerLevel ?? 'write',
        ...(tc.function?.thought_signature ? { thoughtSignature: String(tc.function.thought_signature) } : {}),
      };
      deps.pushPendingWriteCall(pending);

      const messageId = deps.addMessage({
        role: 'assistant',
        kind: 'tool',
        content: '',
        toolCall: pending,
      });

      void (async () => {
        const labels = await resolveArgsForCard(tc.arguments, deps.ctx).catch(() => [] as string[]);
        const extra: string[] = [...labels];
        // Phase-23: a commit card approves the WHOLE staged plan — its
        // synchronous summary only names the batch id, so load the full
        // persisted plan onto the card before the user can approve.
        if (tc.name === 'ai.commit_batch') {
          const planText = await resolveBatchPlanForCard(tc.arguments, deps.ctx).catch(() => '');
          if (planText) extra.push(planText);
        }
        // Epoch guard: labels resolving after a recovery belong to a
        // dead session — never mutate its cards.
        if (myEpoch !== deps.currentEpoch()) return;
        if (extra.length === 0) return;
        deps.updateToolCall(messageId, {
          argsSummary: [pending.argsSummary, ...extra].filter(Boolean).join(' — '),
        });
      })().catch(() => { /* best-effort enrichment */ });
    }

    // Stop loop — waiting for user confirmation
    return false;
  }

  // CIRCUIT BREAKER (2026-12-15 loop fix): a read replayed for the third
  // time with no intervening write carries no new information — stop the
  // loop here and let finalization answer from the data already gathered,
  // instead of burning the whole step budget on identical retries.
  if (dedupedReads.some((r) => (r.dup ?? 0) >= 3)) return false;

  // Reads only — the loop continues.
  return true;
}

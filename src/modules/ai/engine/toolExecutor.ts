import { getTool, getAllTools } from '../tools/registry';
import { useAuthStore } from '@/modules/auth/store';
import { logAudit } from '@/core/utils/auditLogger';
import { sanitizeToolArgs } from './argNormalizers';
import { validateToolArgs } from './argValidator';
import { normalizeArabic, fuzzyMatchScore } from '@/core/utils/normalizeArabic';
import { classifyToolError, type ToolErrorClassification } from './errorTaxonomy';
import type { ToolContext, ToolDefinition, ToolDangerLevel } from '../types';
import { isWriteDanger } from '../types';
import { checkJevPostingTool } from '../jev/jevPostingGuard';
import { stableStringify } from './stableStringify';
import { buildIdempotencyKey } from './batchQueue';
import { isPostingToolName, isPostingTool, argsForcePostedStatus, POST_BLOCKED_MESSAGE } from './postGate';
import { resolveWriteEntityArgs, formatUnresolvedEntitiesForModel } from './entityArgResolver';

/**
 * Tool result cache — avoids redundant read queries within a session.
 * Namespaced by tenant+user+tool and keyed by the JSON of the cleaned args.
 * Invalidated after any write tool execution.
 *
 * Cache key design note: the OLD signature was `getCachedToolResult(name, args)`
 * while every caller passed a pre-composed `${companyId}:${userId}:${tool}` —
 * the parameter named "name" was actually a namespace. The new signature
 * makes both explicit and guards against empty namespaces (which would
 * have silently shared results across tenants).
 */
const toolResultCache = new Map<string, { result: unknown; timestamp: number }>();
const CACHE_TTL_MS = 60_000; // 1 minute
/**
 * P3 fix: the cache was NEVER swept — entries whose keys were never
 * re-requested lived until session end, each holding a full result payload
 * (search result arrays). Bound it: TTL expiry on read (existing) + a hard
 * cap with oldest-first eviction on write.
 */
const CACHE_MAX_ENTRIES = 200;

function cacheKey(namespace: string, name: string, args: Record<string, unknown>): string {
  // P3 fix: JSON.stringify is key-order sensitive — {a:1,b:2} and {b:2,a:1}
  // missed each other. stableStringify (same helper the batch queue uses
  // for idempotency keys) makes logically-equal args hit one entry.
  return `${namespace}:${name}:${stableStringify(args)}`;
}

// stableStringify imported from ./stableStringify (single source).

export function getCachedToolResult(
  namespace: string,
  name: string,
  args: Record<string, unknown>
): { result: unknown } | null {
  if (!namespace) return null; // defensive: never share cache across tenants
  const entry = toolResultCache.get(cacheKey(namespace, name, args));
  if (!entry) return null;
  if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
    toolResultCache.delete(cacheKey(namespace, name, args));
    return null;
  }
  return { result: entry.result };
}

export function setCachedToolResult(
  namespace: string,
  name: string,
  args: Record<string, unknown>,
  result: unknown
): void {
  if (!namespace) return;
  if (toolResultCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = toolResultCache.keys().next();
    if (!oldest.done) toolResultCache.delete(oldest.value);
  }
  toolResultCache.set(cacheKey(namespace, name, args), { result, timestamp: Date.now() });
}

/** Invalidate all cache — called after any write tool executes. */
export function invalidateToolCache(): void {
  toolResultCache.clear();
}

/** Test helper — clears the read-result cache between test runs. */
export function clearToolResultCache(): void {
  toolResultCache.clear();
}

/**
 * Tool executor — the single gate every LLM-requested tool call passes through:
 *   1. tool exists in the registry
 *   2. current user holds the tool's RBAC permission
 *   3. execute with injected context (companyId/userId — never from the LLM)
 *   4. write tools are audit-logged (fire-and-forget)
 */

export interface ExecutionOutcome {
  ok: boolean;
  result?: unknown;
  error?: string;
  /** Structured classification of `error` — present whenever ok === false. */
  errorClass?: ToolErrorClassification;
}

export function resolveTool(name: string): ToolDefinition | undefined {
  return getTool(name);
}

export function canExecute(tool: ToolDefinition): boolean {
  const { hasPermission } = useAuthStore.getState();
  return (
    hasPermission(tool.permission) &&
    (tool.alsoRequires ?? []).every((p) => hasPermission(p))
  );
}

/**
 * Sliding-window rate limiter for tool calls, keyed per user (userId).
 * Caps tool invocations per minute so a runaway agent loop (or a malicious
 * session) cannot hammer the DB or, for write tools, spam document creation.
 *
 * Thresholds are deliberately generous for normal assistant use; the loop cap
 * (MAX_ITERATIONS) is the primary backstop, this is defense-in-depth.
 */
const TOOL_RATE_LIMIT_READ_PER_MINUTE = 300;
const TOOL_RATE_LIMIT_WRITE_PER_MINUTE = 60;
const TOOL_RATE_WINDOW_MS = 60_000;

const callCounter = new Map<string, number[]>();
/**
 * The OLD heuristic (`typeof window === 'undefined'`) silently disabled the
 * limiter in any windowless environment (SSR, workers, a future server
 * runtime). The explicit flag is opt-OUT by the TEST SUITE ONLY — production
 * paths (browser AND any future renderer host) are always rate-limited.
 * `import.meta.env.MODE` is the renderer-safe way to detect vitest (vitest
 * injects MODE === 'test').
 */
const isTest: boolean =
  typeof import.meta !== 'undefined' &&
  (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE === 'test';

function userRateKey(ctx: ToolContext, dangerLevel: string): string {
  return `${ctx.userId}:${dangerLevel}`;
}

function allowCall(ctx: ToolContext, dangerLevel: ToolDangerLevel): boolean {
  // Phase-4: 'post' shares the WRITE bucket (60/min combined write+post),
  // never the generous read bucket.
  const limit = isWriteDanger(dangerLevel) ? TOOL_RATE_LIMIT_WRITE_PER_MINUTE : TOOL_RATE_LIMIT_READ_PER_MINUTE;
  const now = Date.now();
  const key = userRateKey(ctx, dangerLevel === 'read' ? 'read' : 'write');
  const stamps = (callCounter.get(key) || []).filter((t) => now - t < TOOL_RATE_WINDOW_MS);
  if (stamps.length >= limit) return false;
  stamps.push(now);
  callCounter.set(key, stamps);
  return true;
}

/** Reset all rate-limit counters (used by tests). */
export function resetToolRateLimiter(): void {
  callCounter.clear();
}

/**
 * Closest registered tool names to a hallucinated one (whitespace-tolerant:
 * "hr.get_ employees" still matches "hr.get_employees"). Pure, capped at 3.
 */
export function suggestSimilarTools(name: string, limit = 3): string | null {
  const want = normalizeArabic(String(name ?? '').replace(/\s+/g, ''));
  if (!want) return null;
  const scored = getAllTools()
    .map((t) => ({
      name: t.name,
      score: fuzzyMatchScore(want, normalizeArabic(t.name.replace(/\s+/g, ''))),
    }))
    .filter((s) => s.score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.name);
  return scored.length > 0 ? scored.join('، ') : null;
}

/**
 * Hard wall-clock budgets for a single tool execution. A hung DB query (or a
 * stuck adapter call) must never freeze the whole agent loop and UI — the
 * MAX_ITERATIONS loop-cap cannot help because it only counts completed calls.
 *
 * Writes get double: a posting flow (invoice create → lines → journal →
 * stock → balances) is 10–30 sequential IPC queries, and 30s proved too
 * tight on tasked machines (the 2026-09-08 cascade: posting writes timed
 * out while simple writes passed on the same database).
 */
const TOOL_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 60_000;

export async function executeToolCall(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext
): Promise<ExecutionOutcome> {
  const tool = getTool(name);
  if (!tool) {
    // Did-you-mean (live 2026-10-02: "hr.get_ employees" with a stray space
    // died as a bare unknown). Suggest the closest registered siblings so
    // one typo costs a correction, not a spiral.
    const hint = suggestSimilarTools(name);
    const error = `أداة غير معروفة: ${name}${hint ? ` — هل تقصد: ${hint}؟` : ''}`;
    return { ok: false, error, errorClass: classifyToolError(error) };
  }

  if (!canExecute(tool)) {
    const needed = [tool.permission, ...(tool.alsoRequires ?? [])].join(' + ');
    const error = `ليس لديك صلاحية تنفيذ هذه العملية (${needed})`;
    return { ok: false, error, errorClass: classifyToolError(error) };
  }

  // Entity-reference normalization (covers direct card execution AND the batch
  // worker — batch items may carry partial names/codes when enqueued). Already
  // resolved UUIDs and {{ref}} placeholders pass through in O(1).
  let effectiveArgs = args;
  if (isWriteDanger(tool.dangerLevel)) {
    try {
      const resolvedRefs = await resolveWriteEntityArgs(name, args, ctx);
      if (resolvedRefs.unresolved.length > 0) {
        const error = formatUnresolvedEntitiesForModel(resolvedRefs.unresolved);
        return { ok: false, error, errorClass: classifyToolError(error, 'INVALID_VALUE') };
      }
      effectiveArgs = resolvedRefs.args;
    } catch {
      // Never block a write on a resolution infrastructure failure — existing
      // tool-side checks still fail closed on invalid ids.
      effectiveArgs = args;
    }
  }

  // Single hygiene choke-point: Arabic digits, thousands separators and
  // free-form dates ("12-8", "15 أغسطس 2026") are normalized before any
  // tool sees them — present and future tools inherit this for free.
  const { args: sanitizedArgs } = sanitizeToolArgs(effectiveArgs);
  // Tool-declared dialect normalization (types.ts normalizeArgs) runs AFTER
  // generic sanitization and BEFORE the schema gate / cache keying, so a
  // guessed-but-equivalent shape (`viewName`, nested `spec`) validates and
  // executes instead of burning a correction round-trip. Runs on the
  // sanitized copy — never mutates the model's original arguments.
  let cleanArgs = sanitizedArgs;
  if (tool.normalizeArgs) {
    try {
      cleanArgs = tool.normalizeArgs({ ...sanitizedArgs });
    } catch {
      cleanArgs = sanitizedArgs;
    }
  }

  // POST GATE (2026-12-10): posting requires an explicit user request.
  // ctx.postRequested is stamped by the engine from the originating text
  // (batch worker: from the persisted batch intent) — the model cannot
  // set it. Catches posting tools AND create-with-posted-status smuggles
  // on every path incl. the batch worker (runToolCalls refuses earlier
  // with a card-less tool result; this is the execution backstop).
  // Post gate is NOT test-skipped: it is a product invariant, and its own
  // flow tests must exercise the real refusal (unlike rate limits).
  if (!ctx.postRequested) {
    const isPosting = isPostingTool(tool) || isPostingToolName(name);
    if (isPosting) {
      return { ok: false, error: POST_BLOCKED_MESSAGE, errorClass: classifyToolError(POST_BLOCKED_MESSAGE, 'PERMISSION') };
    }
    if (isWriteDanger(tool.dangerLevel) && argsForcePostedStatus(cleanArgs)) {
      // A create that tries to land directly in 'posted': force the draft
      // status instead of refusing — drafts are the default outcome of
      // every non-posting command, and the tool layer also defaults to
      // draft (defense in depth, silent downgrade is safe here because
      // 'draft' is the documented default product behavior).
      cleanArgs.status = 'draft';
    }
  }

  // Phase-1 schema gate: validate against the tool's DECLARED parameters
  // (required/enum/container types) before any execution path — a malformed
  // call self-corrects in one round-trip instead of executing with silently
  // dropped/garbage args. Conservative by design (see argValidator.ts):
  // undeclared alias keys and coercible scalars pass untouched.
  const argIssues = validateToolArgs(tool.parameters, cleanArgs);
  if (argIssues.length > 0) {
    const error = `Invalid arguments for "${tool.name}": ${argIssues.join('; ')}. Correct the arguments to match the tool schema and retry.`;
    return { ok: false, error, errorClass: classifyToolError(error, 'INVALID_VALUE') };
  }

  if (!isTest && isWriteDanger(tool.dangerLevel)) {
    try {
      const postingCheck = await checkJevPostingTool(ctx.companyId, name, tool, cleanArgs);
      if (postingCheck.result.verdict === 'block') {
        const error = `تم منع التنفيذ بواسطة JEV: ${postingCheck.result.reason}`;
        return { ok: false, error, errorClass: classifyToolError(error) };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `فشل فحص JEV: ${message}`, errorClass: classifyToolError(message) };
    }
  }

  if (!isTest && !allowCall(ctx, tool.dangerLevel)) {
    const error = 'تم تجاوز حد الاستدعاءات المسموح به — حاول مرة أخرى بعد قليل';
    return { ok: false, error, errorClass: classifyToolError(error) };
  }

  // Read tools: check cache first (namespaced per tenant+user)
  if (tool.dangerLevel === 'read') {
    const cached = getCachedToolResult(`${ctx.companyId}:${ctx.userId}`, name, cleanArgs);
    if (cached) return { ok: true, result: cached.result };
  }

  try {
    const budget = isWriteDanger(tool.dangerLevel) ? WRITE_TIMEOUT_MS : TOOL_TIMEOUT_MS;
    const controller = new AbortController();
    const execCtx: ToolContext =
      isWriteDanger(tool.dangerLevel)
        ? { ...ctx, idempotencyKey: buildIdempotencyKey(name, cleanArgs) }
        : { ...ctx };
    // Pass an abort signal to tools that support cancellation. Timeout still
    // returns an honest error; adapters that cannot abort are NOT assumed to
    // have rolled back, so we never auto-retry a write.
    const result = await withTimeout(
      tool.execute(cleanArgs, execCtx, controller.signal),
      budget,
      tool.labelAr,
      tool.dangerLevel,
      controller,
    );

    // Honesty gate: tools signal failure by RETURNING { error } (not by
    // throwing) — every tool in the registry follows this convention. A
    // returned error must surface as a FAILED outcome (red card + guidance +
    // no success credit), never as a green card carrying an error payload.
    // Without this, a failed batch creation renders as "success" and the
    // worker never starts — the exact silent Batch Failure of 2026-09-08.
    if (
      result !== null &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      typeof (result as { error?: unknown }).error === 'string'
    ) {
      const error = (result as { error: string }).error;
      // A tool that forwards its adapter's stable key lets the taxonomy skip
      // the regex entirely — no tool does today, so this is a contract, not a
      // path: when the first one does, the classification is already exact.
      const stableKey = (result as { errorCode?: unknown }).errorCode;
      return {
        ok: false,
        error,
        errorClass: classifyToolError(error, typeof stableKey === 'string' ? stableKey : undefined),
      };
    }

    if (isWriteDanger(tool.dangerLevel)) {
      // Invalidate all cache after write/post — data may have changed
      invalidateToolCache();

      const user = useAuthStore.getState().user;
      // recordId must identify the AFFECTED entity, not the tool — an audit
      // trail keyed by tool name cannot be joined to the document it created.
      const recordId = extractRecordId(result) ?? name;
      void logAudit({
        userId: ctx.userId,
        username: user?.username,
        action: auditActionFor(name),
        tableName: 'ai_tool_calls',
        recordId,
        recordLabel: tool.labelAr,
        newValues: { tool: name, args: cleanArgs, result: summarizeForAudit(result) },
        companyId: ctx.companyId,
      });
    } else {
      // Cache read tool results (namespaced per tenant+user)
      setCachedToolResult(`${ctx.companyId}:${ctx.userId}`, name, cleanArgs, result);
    }

    return { ok: true, result };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return { ok: false, error, errorClass: classifyToolError(error) };
  }
}

/**
 * Best-effort affected-entity id from a tool result. Creation tools return
 * `<entity>Id` (customerId, invoiceId…) or `id`; wizards return the strongest
 * document id. Never throws and never invents an id.
 */
function extractRecordId(result: unknown): string | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const r = result as Record<string, unknown>;
  const preferred = [
    'invoiceId', 'voucherId', 'returnId', 'quotationId', 'orderId',
    'productId', 'customerId', 'supplierId', 'employeeId', 'accountId',
    'workOrderId', 'bomId', 'transactionId', 'paymentId', 'id',
  ];
  for (const key of preferred) {
    const v = r[key];
    if (typeof v === 'string' && /^[0-9a-fA-F-]{20,}$/.test(v)) return v;
  }
  return null;
}

function summarizeForAudit(result: unknown): unknown {
  try {
    const json = JSON.stringify(result);
    return json.length > 500 ? json.slice(0, 500) : result;
  } catch {
    return null;
  }
}

/**
 * Derive the honest audit action from the tool name — an audit log that says
 * "create" for a delete is a misleading trail (the P1 audit finding). Falls
 * back to 'update' for ambiguous verbs so the log never claims a create that
 * didn't happen.
 */
export function auditActionFor(toolName: string): 'create' | 'update' | 'delete' | 'post' {
  const action = toolName.split('.')[1] ?? '';
  if (action.startsWith('create_') || action.startsWith('generate_')) return 'create';
  if (action.startsWith('delete_') || action.startsWith('deactivate_')) return 'delete';
  if (action.startsWith('post_') || action.startsWith('pay_') || action.startsWith('apply_')) return 'post';
  if (
    action.startsWith('update_') ||
    action.startsWith('convert_') ||
    action.startsWith('win_') ||
    action.startsWith('complete_') ||
    action.startsWith('save_') ||
    action.startsWith('start_')
  ) return 'update';
  // Wizards chain multiple ops — the dominant effect is a new posted document.
  if (action.startsWith('process_')) return 'post';
  return 'update';
}

/**
 * Race a promise against a wall-clock budget. The losing side produces an
 * honest, actionable error instead of an eternal "executing" card.
 * The underlying promise is NOT aborted (adapter queries own their cleanup);
 * the unhandled-rejection path is guarded by the .catch(() => {}) noop so a
 * late failure after timeout can never crash the renderer.
 */
function withTimeout<T>(p: Promise<T>, ms: number, labelAr: string, dangerLevel?: ToolDangerLevel, controller?: AbortController): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const secs = Math.round(ms / 1000);
      const hint = isWriteDanger(dangerLevel)
        ? ` — إن تكرر، أعد المحاولة لاحقاً (الدفعة نفسها تُستأنف ولا تُقسَّم أبداً)`
        : ` — جرّب طلباً أصغر أو أعِد المحاولة`;
      try { controller?.abort(); } catch { /* abort is best-effort */ }
      reject(new Error(`انتهت مهلة تنفيذ الأداة "${labelAr}" (${secs} ثانية) — قد يكون الاتصال بقاعدة البيانات بطيئاً${hint}.`));
    }, ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
    // Post-timeout failures from the abandoned call must stay unobserved.
    p.catch(() => { /* already rejected by the timer */ });
  });
}

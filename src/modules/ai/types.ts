import type { Permission } from '@/modules/auth/types';
import type { ChatAttachmentMeta } from './attachments/attachmentTypes';

/**
 * AI Harness module types.
 *
 * Two message domains:
 * - LlmMessage / LlmTool  — the OpenAI-compatible wire format sent to the provider
 * - ChatMessage           — the UI-side message rendered in the chat panel
 */

// ─── LLM wire format (OpenAI-compatible) ────────────────────────────────────

export interface LlmOutgoingToolCall {
  id: string;
  type: 'function';
  /** The function call — Gemini may include extra fields like thought_signature that must round-trip. */
  function: { name: string; arguments: string; [key: string]: unknown };
}

/**
 * Multimodal content parts (OpenAI-compatible wire format).
 * Text travels as before; images ride as image_url (model reads invoice
 * photos directly); audio rides as input_audio (model transcribes + acts).
 * Parts are pruned to text-only for all but the latest user turn so long
 * sessions stop re-sending megabytes of base64 every request.
 */
export type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'input_audio'; input_audio: { data: string; format: string } };

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | LlmContentPart[] | null;
  tool_call_id?: string;
  tool_calls?: LlmOutgoingToolCall[];
}

export interface LlmTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>; // JSON Schema object
  };
}

export interface LlmToolCallResult {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Raw function object from the provider response — preserves extra fields (e.g. Gemini thought_signature). */
  function?: Record<string, unknown>;
  /**
   * Phase-23: the provider's argument JSON was truncated (output ceiling)
   * and could not be parsed — `arguments` is a meaningless {}. The engine
   * must refuse to execute this call and tell the model to re-emit in
   * smaller chunks (draft appends), instead of carding an empty/garbled
   * call whose omitted remainder is silently forgotten.
   */
  argsTruncated?: boolean;
}

export interface LlmCompletionData {
  content: string;
  toolCalls: LlmToolCallResult[];
  finishReason: string | null;
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
  /**
   * Failover provenance (B3): host that served this turn when it was NOT the
   * primary. Optional — transports set it, the engine ignores it.
   */
  failoverFrom?: string | null;
  /**
   * Phase-25: provider cut a TEXT answer at the output ceiling
   * (finish_reason 'length'). The finalize path discloses it instead of
   * presenting a truncated reply as complete.
   */
  textTruncated?: boolean;
}

// ─── Public AI configuration (as seen by the renderer — key always masked) ──

export interface AiPublicConfig {
  provider: string;
  baseUrl: string;
  model: string;
  enabled: boolean;
  hasApiKey: boolean;
  maskedKey: string | null;
  keySource: 'env' | 'db' | 'managed' | null;
  /** How the browser-mode key is stored at rest (P1-1). */
  keyStorage: 'encrypted-device' | 'plaintext-legacy' | 'foreign-envelope' | 'none' | 'session';
  /** Browser-only kill-switch (P1-1): when true the browser bridge refuses all LLM traffic. */
  browserDisabled: boolean;
  /** Session token budget (B2): max total tokens per chat session; null/0 = unlimited. */
  tokenBudget: number | null;
  /**
   * Phase-1 prompt caching: when true (default), known Anthropic/OpenRouter/
   * OpenAI endpoints receive explicit cache markers/routing keys for the
   * stable system-prompt prefix. Unknown/custom gateways never receive them
   * regardless; this switch is the escape hatch for a known host whose
   * gateway rejects the fields.
   */
  promptCacheEnabled: boolean;
  /** Fallback provider presence (B3): a second key is stored (masked below). */
  hasFallbackKey: boolean;
  maskedFallbackKey: string | null;
  /** Fallback route (non-secret parts, B3) for prefilling the settings form. */
  fallbackProvider: string | null;
  fallbackBaseUrl: string | null;
  fallbackModel: string | null;
  /** Managed hosting: the provider/key are platform-owned (never shown). */
  managed?: boolean;
  /** Managed hosting: models allowed by the tenant's plan. */
  allowedModels?: string[];
  /** Managed hosting: AI wallet snapshot from the runtime context. */
  usage?: { usedUsd: number; allowanceUsd: number; periodEnd: string | null } | null;
}

export interface AiSaveConfigPayload {
  companyId: string;
  provider?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  enabled?: boolean;
  /** Browser-only kill-switch for LLM traffic in web/PGlite mode. */
  browserDisabled?: boolean;
  /** Delete the stored browser-mode key (rotation/revocation). */
  revokeKey?: boolean;
  /** Session token budget (B2): 0/null = unlimited. */
  tokenBudget?: number | null;
  /** Phase-1 prompt caching switch (see AiPublicConfig.promptCacheEnabled). */
  promptCacheEnabled?: boolean;
  /** Fallback provider (B3): second route tried once on transient primary failure. */
  fallbackProvider?: string;
  fallbackBaseUrl?: string;
  fallbackModel?: string;
  fallbackApiKey?: string;
  /** Delete the stored fallback key. */
  revokeFallbackKey?: boolean;
}

// ─── Chat persistence ───────────────────────────────────────────────────────

export interface AiChatSessionSummary {
  id: string;
  title: string | null;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AiSaveSessionPayload {
  companyId: string;
  userId: string;
  sessionId?: string | null;
  title: string | null;
  messages: ChatMessage[];
  /** P1 append-only persistence: when true, only INSERT new messages
   *  (skip DELETE + header UPDATE). Caller must filter `messages` to new
   *  ones and preserve their original sort_order. */
  appendOnly?: boolean;
}

// ─── Streaming ──────────────────────────────────────────────────────────────

export interface LlmStreamChunk {
  type: 'content' | 'tool_call_delta' | 'finish' | 'tool_call_extra';
  content?: string;
  toolCall?: {
    index: number;
    id?: string;
    function?: { name?: string; arguments?: string };
    thought_signature?: string;
  };
  /** Gemini thought_signature forwarded at the message level (see aiHandler.js). */
  thoughtSignature?: string;
  finishReason?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
}

export interface LlmCompletionStreamData {
  chunks: LlmStreamChunk[];
}

// ─── Tool definitions ───────────────────────────────────────────────────────

/**
 * Read-only view of the session task ledger (engine/taskLedger.ts) — handed
 * to tools via ctx so the batch enqueuer can refuse re-creating an entity
 * this session already created. Structural (no import) to avoid a cycle.
 */
export interface ToolLedgerView {
  /** Entity with the same normalized name created earlier in this session. */
  findDuplicateName(name: string): { display: string; tool: string } | null;
  /**
   * True when a batch item with this idempotency key (tool + stable args
   * hash) already completed in this session — cross-batch duplicate guard
   * for documents too (invoices/vouchers), not just master entities.
   * Optional: older ledger fakes in tests may omit it.
   */
  hasCompletedKey?(key: string): boolean;
}

export interface ToolContext {
  companyId: string;
  userId: string;
  /** Present on calls issued by the chat engine; absent in raw unit tests. */
  ledger?: ToolLedgerView;
  /** Stable at-most-once key for writes; tools may forward to server idempotency. */
  idempotencyKey?: string;
  /**
   * Hash of the originating user request (Phase-23). Batch creation paths
   * stamp it on the batch row; the worker's re-entry twin guard uses it
   * (with the item idempotency key) to skip exact re-executions of the
   * same command in later sessions. Absent outside the engine loop.
   */
  requestHash?: string;
  /**
   * Post-gate intent (2026-12-10 directive): true ONLY when the user's
   * originating text explicitly asked to post (see engine/postGate.ts).
   * Posting tools + posted-status creates are refused when absent/false.
   * Stamped by the chat engine at send time and re-stamped by the batch
   * worker from the persisted batch intent — never model-controlled.
   */
  postRequested?: boolean;
  /**
   * Target user-facing reply language for the current turn (ISO 639-1 code,
   * e.g. 'ar' | 'en' | 'fr' | 'es'). Resolved deterministically by
   * languagePolicy from the user's message with UI-language fallback; used
   * for localized deterministic harness notices — never model-controlled.
   */
  responseLanguage?: string;
}

/**
 * Danger levels (Phase-4): 'read' executes silently; 'write' creates/
 * edits drafts and needs confirmation; 'post' is a write whose effect is
 * POSTING (pay_/post_/apply_ financial actions — JE created, stock moved,
 * balances settled). 'post' shares every write safeguard (confirmation,
 * audit, idempotency, write rate bucket, write timeout) and additionally
 * marks the card/audit trail as a posting. Use isWriteDanger() for the
 * write-like checks — never compare against 'write' alone.
 */
export type ToolDangerLevel = 'read' | 'write' | 'post';

/** True for write-like levels ('write' | 'post') — everything a read is not. */
export function isWriteDanger(level: ToolDangerLevel | undefined): boolean {
  return level !== undefined && level !== 'read';
}

export interface ToolDefinition {
  /** Unique tool name sent to the LLM, e.g. 'sales.get_invoices'. */
  name: string;
  /**
   * Optional canonical English description for the LLM wire schema.
   * When omitted, `toLlmTools` uses the central English description overlay
   * (`toolDescriptionsEn.ts`); `descriptionAr` remains the Arabic admin/audit text.
   */
  descriptionEn?: string;
  /** Optional short English label (display / discovery). */
  labelEn?: string;
  /** Arabic description (admin UI, cards, audit and contract gates). */
  descriptionAr: string;
  /** Short Arabic label shown in the UI when the tool runs. */
  labelAr: string;
  /** RBAC permission required to execute — checked before every run. */
  permission: Permission;
  /**
   * Phase-1: additional permissions a COMPOSITE tool needs beyond its
   * primary gate (e.g. create_and_post needs create AND post). Visibility
   * (registry) and execution (executor) require ALL of them — a wizard
   * must never widen authority past its strongest declared step.
   */
  alsoRequires?: Permission[];
  /** 'write' tools always require explicit user confirmation. */
  dangerLevel: ToolDangerLevel;
  /**
   * Phase-0: TRUE when executing this tool POSTS to the ledger — it creates
   * a journal entry, moves stock, or settles a party balance, in one atomic
   * step. Declared by the tool author because only they know what their
   * `execute()` actually does.
   *
   * This is the missing half of the no-posting-by-default gate. The gate
   * matched tool NAMES (`POSTING_TOOL_RE`) and `dangerLevel:'post'`, but a
   * whole family of ledger-posting tools slipped past BOTH: their names
   * contain no "post" and their `dangerLevel` stayed `'write'` because the
   * composite step is one call, not two. `pos.checkout_sale` (invoice + JE +
   * COGS + stock), `accounting.create_journal_flow` (create + post + manual
   * rollback), `accounting.close_fiscal_year`, `accounting.reverse_document`,
   * `accounting.run_depreciation`, `accounting.revalue_fx`, `tax.file_period`
   * (VAT settlement JE), `accounting.create_fixed_asset` (capitalization JE),
   * `accounting.dispose_fixed_asset` (disposal JE), `inventory.transfer_stock`
   * (stock move + JE).
   *
   * Consequence of the gap: "ديهم الأصول" / "سوِّ فروق الصرف" / "اقفل الإقرار
   * الضريبي" executed permanent ledger entries with NO explicit posting
   * request. The gate reads this flag, the batch preflight reads it, and the
   * contract test requires it on every ledger-posting tool — one field,
   * one place, enforced statically instead of by name guessing.
   */
  postsLedger?: boolean;
  /** JSON Schema object describing the tool parameters (sent to the LLM). */
  parameters: Record<string, unknown>;
  /**
   * App route to open after a successful run — powers the navigate chip.
   * Declared ON the tool (single source of truth); the suggestion engine
   * falls back to its prefix maps for tools that predate this field.
   */
  route?: string;
  /**
   * Human-readable summary of a call — shown on the confirmation card
   * before execution of write tools.
   */
  summarizeArgs?: (args: Record<string, unknown>, ctx?: ToolContext) => string | Promise<string>;
  /**
   * Optional pre-validation dialect normalization. Live-session audit
   * (2027-01-01): models guess plausible-but-wrong arg shapes (`viewName`
   * for `view`, a nested `spec:{...}` wrapper, `field/operator` filter
   * keys) and each guess burned a full round-trip before the mandatory
   * field was rejected. A tool MAY declare this hook to fold common
   * dialects into its declared schema BEFORE the schema gate runs;
   * unknown leftovers still fail validation exactly as before.
   */
  normalizeArgs?: (args: Record<string, unknown>) => Record<string, unknown>;
  /** Executes the tool against module APIs. companyId/userId injected via ctx. */
  execute: (args: Record<string, unknown>, ctx: ToolContext, signal?: AbortSignal) => Promise<unknown>;
}

// ─── UI chat messages ───────────────────────────────────────────────────────

export type ToolCallStatus =
  | 'pending-confirmation'
  | 'executing'
  | 'success'
  | 'error'
  | 'rejected';

/**
 * Structured report payload attached to a successful read-tool card so the
 * chat renders a real table + chart (and per-reply print/PDF/Excel) instead
 * of a truncated text table. Derived deterministically from the tool result
 * by engine/reportData.ts — never model-authored, so numbers cannot drift.
 * Persisted inside the tool_call JSONB (bounded: ≤200 rows, ≤8 columns).
 */
export type ChatChartType = 'bar' | 'line' | 'area' | 'pie';

export interface ChatChartSpec {
  type: ChatChartType;
  title: string;
  /** Row key used for category axis / slice labels. */
  categoryKey: string;
  /** Arabic label for the category axis. */
  categoryLabel: string;
  series: Array<{ key: string; label: string }>;
}

export interface ChatReportColumn {
  key: string;
  label: string;
  /** 'money' | 'number' | 'quantity' | 'percent' | 'date' | 'text' (report format vocabulary). */
  format?: string;
}

export interface ChatReportData {
  title: string;
  columns: ChatReportColumn[];
  rows: Record<string, unknown>[];
  /** KPI summary lines derived from scalar stats on the same payload. */
  summary?: string[];
  /** Column totals (numeric columns) for a totals footer row. */
  totals?: { label: string; values: Record<string, number> };
  chart?: ChatChartSpec;
  /** True when rows were capped for persistence (full count in summary). */
  truncated?: boolean;
  totalAvailable?: number;
}

export interface PendingToolCall {
  callId: string;
  toolName: string;
  label: string;
  args: Record<string, unknown>;
  argsSummary?: string;
  status: ToolCallStatus;
  dangerLevel: ToolDangerLevel;
  /** Gemini thought_signature — persisted + restored for thought-chaining. */
  thoughtSignature?: string;
  /** Compact string summary of the execution result (success or error). */
  resultSummary?: string;
  /**
   * Batch this card drives (ai.enqueue_batch / ai.resume_batch). Persisted
   * inside tool_call JSONB — backward compatible (absent on old rows).
   * MessageBubble renders a live BatchProgressCard whenever present.
   */
  batchId?: string;
  /**
   * Structured report for read tools (tables/charts/KPIs) — rendered by
   * ChatReportCard with per-reply print/PDF/Excel. Absent for writes and
   * non-tabular results. See engine/reportData.ts.
   */
  report?: ChatReportData;
}

export type ChatMessageKind = 'text' | 'tool' | 'error';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  kind: ChatMessageKind;
  content: string;
  toolCall?: PendingToolCall;
  /**
   * Attachment metadata + extracted text (Package B). Binaries are NOT here
   * — they live in the renderer's attachmentBlobs registry and expire with
   * the session; meta persists so history stays meaningful.
   */
  attachments?: ChatAttachmentMeta[];
  createdAt: number;
}

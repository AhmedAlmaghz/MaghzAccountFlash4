/**
 * AI job-queue IPC contract — shared by the Electron main-process handlers
 * (electron/aiHandler.js), the PGlite browser fallback (browserBridge.ts)
 * and the renderer client (api/batch.ts).
 *
 * Zero imports: type-only, so no module cycles. Phase-23: there is ONE
 * implementation of every statement (api/_lib/batchQueueCore.js) executed
 * by both transports — this file only carries the wire shapes.
 */

/** 'draft' = staged plan (plan→append→commit), not yet approved/runnable. */
export type JobBatchStatus = 'draft' | 'pending' | 'running' | 'paused' | 'done' | 'partial' | 'cancelled';

export type JobItemStatus = 'queued' | 'running' | 'done' | 'failed' | 'skipped';

/**
 * Materialized dependencies for one item (Phase-23). The core resolves all
 * three kinds into ai_job_item_deps rows:
 *  - seqs: global seq numbers of items written by EARLIER calls (or, for a
 *    one-shot create, payload indices),
 *  - refs: producer ref NAMES (resolve against prior items or same call),
 *  - locals: same-call positions (append calls only).
 */
export interface JobBatchItemDeps {
  seqs?: number[];
  refs?: string[];
  locals?: number[];
}

export interface JobBatchItemInput {
  tool_name: string;
  args: Record<string, unknown>;
  after_seq: number | null;
  depends_on?: JobBatchItemDeps;
  idempotency_key: string;
  /** Human display note (direction badge…) — never executed. */
  label?: string | null;
  /** Stable name later items address via {{ref}} / @ref. */
  ref?: string | null;
}

export interface JobBatchSummary {
  id: string;
  kind: string;
  title: string | null;
  totalCount: number;
  doneCount: number;
  failedCount: number;
  skippedCount: number;
  status: JobBatchStatus;
  /** Plan-time declared item total (migration 0015 completeness check); null if unset. */
  expectedCount: number | null;
  /** Hash of the originating user request — re-entry twin guard input. */
  requestHash: string | null;
  /** Phase-24: originating request explicitly asked to post (else false). */
  postRequested: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface JobBatchItem {
  id: string;
  seq: number;
  toolName: string;
  args: Record<string, unknown>;
  afterSeq: number | null;
  label: string | null;
  ref: string | null;
  resultData: Record<string, string | number | boolean> | null;
  status: JobItemStatus;
  attempts: number;
  lastError: string | null;
  errorCode: string | null;
  resultRef: string | null;
  /** Persisted key (twin guard / ledger registration). Present on core reads+claims. */
  idempotencyKey?: string | null;
}

export interface JobBatchDetail extends JobBatchSummary {
  items: JobBatchItem[];
}

/**
 * Max items claimed per worker round-trip.
 *
 * P1 fix (2026-09-11 audit): was 100. A 100-item chunk meant a user pressing
 * pause/cancel waited for up to ~99 more financial writes before the worker
 * noticed (the header is only re-checked at chunk boundaries), and a crash
 * mid-chunk left 100 items 'running' for recover to fail. At 10, cancel is
 * honored within ~9 items, recover windows stay small, and the extra claim
 * CTEs are cheap (one statement per 10 items). Large batches still run —
 * just in short rounds instead of one long one. (There is NO per-batch
 * size cap: every operation of a request goes into ONE batch — removing
 * the old 500-item create cap + split guidance was a product decision,
 * Phase-22; this claim limit is internal worker scheduling within that
 * single batch, not a split.)
 */
export const BATCH_CLAIM_LIMIT = 10;

/** Attempts per item before it is marked failed permanently (1 + 3 retries). */
export const BATCH_MAX_ATTEMPTS = 4;

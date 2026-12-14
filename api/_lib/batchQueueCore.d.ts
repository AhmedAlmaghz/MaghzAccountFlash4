/**
 * Types for batchQueueCore.js — the plain-JS single-source AI job-queue
 * core (Phase-23). Node ignores this file; TypeScript resolves it for
 * `import ... from '<path>/batchQueueCore.js'`. Lives in api/_lib/ with
 * the implementation so the Electron packager (package.json build.files)
 * ships it into the asar.
 */

export const BATCH_MAX_ATTEMPTS: number;
export const BATCH_CLAIM_CAP: number;
export const INSERT_CHUNK_ROWS: number;
export const RESULT_DATA_JSON_BUDGET: number;

export interface BatchExec {
  query: (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;
  transaction?: <T>(fn: (query: BatchExec['query']) => Promise<T>) => Promise<T>;
}

export interface BatchItemDepsInput {
  seqs?: number[];
  refs?: string[];
  locals?: number[];
}

export interface BatchItemInput {
  tool_name: string;
  args: Record<string, unknown>;
  after_seq?: number | null;
  depends_on?: BatchItemDepsInput;
  idempotency_key: string;
  label?: string | null;
  ref?: string | null;
}

export interface BatchIdentity {
  companyId: string;
  userId: string;
}

export interface CreateBatchInput extends BatchIdentity {
  title?: string | null;
  kind?: string;
  sessionId?: string | null;
  status?: 'pending' | 'draft';
  expectedCount?: number | null;
  requestHash?: string | null;
  /** Phase-24 posting intent (explicit true only; stored fail-closed). */
  postRequested?: boolean;
  items: BatchItemInput[];
}

export interface CreateBatchResult {
  batchId: string;
  total: number;
  inserted: number;
}

export interface AppendBatchResult {
  appended: number;
  deduped: number;
  total: number;
  firstSeq: number;
}

export interface CommitBatchResult {
  batchId: string;
  total: number;
  expectedCount: number | null;
}

export interface ClaimedBatchItem {
  id: string;
  seq: number;
  toolName: string;
  args: Record<string, unknown>;
  afterSeq: number | null;
  label: string | null;
  ref: string | null;
  resultData: null;
  status: 'running';
  lastError: null;
  errorCode: null;
  resultRef: null;
  attempts: number;
  idempotencyKey: string | null;
}

export interface BatchIndexEntry {
  seq: number;
  ref: string | null;
  idempotencyKey: string;
}

export interface BatchHeaderOut {
  id: string;
  kind: string;
  title: string | null;
  totalCount: number;
  doneCount: number;
  failedCount: number;
  skippedCount: number;
  status: string;
  expectedCount: number | null;
  requestHash: string | null;
  postRequested: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BatchItemOut {
  id: string;
  seq: number;
  toolName: string;
  args: Record<string, unknown>;
  afterSeq: number | null;
  label: string | null;
  ref: string | null;
  status: string;
  attempts: number;
  lastError: string | null;
  errorCode: string | null;
  resultRef: string | null;
  resultData: Record<string, string | number | boolean> | null;
  idempotencyKey: string | null;
}

export interface BatchDetailOut extends BatchHeaderOut {
  items: BatchItemOut[];
}

export function isValidBatchItem(it: unknown): boolean;

export function truncateScalarsForPersist(
  data: Record<string, string | number | boolean> | null | undefined,
): Record<string, string | number | boolean> | null;

export function createBatch(exec: BatchExec, input: CreateBatchInput): Promise<CreateBatchResult>;
export function appendBatchItems(
  exec: BatchExec,
  input: BatchIdentity & { batchId: string; items: BatchItemInput[] },
): Promise<AppendBatchResult>;
export function commitBatch(
  exec: BatchExec,
  input: BatchIdentity & { batchId: string },
): Promise<CommitBatchResult>;
export function batchIndex(
  exec: BatchExec,
  input: BatchIdentity & { batchId: string },
): Promise<BatchIndexEntry[]>;
export function claimBatch(
  exec: BatchExec,
  input: BatchIdentity & { batchId: string; limit?: number; workerId?: string },
): Promise<ClaimedBatchItem[]>;
export function itemDone(
  exec: BatchExec,
  input: BatchIdentity & {
    batchId: string;
    itemId: string;
    resultRef?: string | null;
    resultData?: Record<string, string | number | boolean> | null;
  },
): Promise<{ finalStatus: string | null }>;
export function itemFail(
  exec: BatchExec,
  input: BatchIdentity & {
    batchId: string;
    itemId: string;
    error?: string;
    errorCode?: string | null;
    retryable?: boolean;
  },
): Promise<{ retried: boolean; attempts?: number; skipped?: number; finalStatus?: string | null }>;
export function setBatchStatus(
  exec: BatchExec,
  input: BatchIdentity & { batchId: string; status: 'paused' | 'running' | 'cancelled' },
): Promise<{ status: string; skipped: number }>;
export function clearQueue(
  exec: BatchExec,
  input: BatchIdentity,
): Promise<{ cancelled: number; skipped: number; cleared: number }>;
export function recoverBatch(
  exec: BatchExec,
  input: BatchIdentity & { batchId: string },
): Promise<{ recoveredFailed: number; recoveredSkipped: number; finalStatus: string | null }>;
export function retryFailedBatch(
  exec: BatchExec,
  input: BatchIdentity & { batchId: string },
): Promise<{ requeued: number; unskipped: number }>;
export function releaseBatchItems(
  exec: BatchExec,
  input: BatchIdentity & { batchId: string; workerId: string; itemIds: string[] },
): Promise<{ released: number }>;
export function getBatch(
  exec: BatchExec,
  input: BatchIdentity & { batchId: string },
): Promise<BatchDetailOut>;
export function listBatches(
  exec: BatchExec,
  input: BatchIdentity & { status?: string },
): Promise<BatchHeaderOut[]>;
export function findDoneTwin(
  exec: BatchExec,
  input: { companyId: string; requestHash?: string | null; idempotencyKey?: string | null; excludeBatchId: string },
): Promise<{ batchId: string; seq: number } | null>;

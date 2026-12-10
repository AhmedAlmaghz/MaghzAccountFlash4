import type {
  AiChatSessionSummary,
  AiPublicConfig,
  AiSaveConfigPayload,
  AiSaveSessionPayload,
  ChatMessage,
  LlmCompletionData,
  LlmMessage,
  LlmStreamChunk,
  LlmTool,
} from '../types';
import type {
  JobBatchDetail,
  JobBatchItem,
  JobBatchItemInput,
  JobBatchSummary,
} from './batchTypes';
import { getDbMode } from '@/core/database/adapters';

/**
 * Renderer-side client for the AI Harness bridge.
 * Desktop → window.electronAI (only when the active DB mode is `pg`);
 * otherwise → the in-browser bridge (PGlite). Every method returns an honest
 * `{ success: false, error }` when neither transport can serve it.
 */

interface IpcResult<T> {
  success: boolean;
  data?: T;
  error?: string;
}

type StreamChunkCallback = (chunk: LlmStreamChunk) => void;
type StreamDoneCallback = (result: { success: boolean; error?: string }) => void;

interface ElectronAI {
  getConfig: (companyId: string) => Promise<IpcResult<AiPublicConfig>>;
  saveConfig: (payload: AiSaveConfigPayload) => Promise<IpcResult<void>>;
  testConnection: (payload: {
    companyId: string;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  }) => Promise<IpcResult<{ model: string }>>;
  listModels?: (payload: {
    companyId: string;
    baseUrl?: string;
    apiKey?: string;
  }) => Promise<IpcResult<string[]>>;
  complete: (payload: {
    companyId: string;
    messages: LlmMessage[];
    tools?: LlmTool[];
    temperature?: number;
    maxTokens?: number;
  }) => Promise<IpcResult<LlmCompletionData>>;
  /**
   * JEV System One via the main process (no renderer CORS). Optional for
   * bridges that predate it (e2e stub, older preloads) — jevClient falls
   * back to direct SDK fetch when absent.
   */
  jevSystemOne?: (payload: {
    state: unknown;
    questions: Record<string, unknown>;
    model?: string;
    baseUrl?: string;
    apiKey?: string;
  }) => Promise<IpcResult<{ model: string; answers: Record<string, unknown>; usage: { input_tokens: number; output_tokens: number } }>>;
  startStream: (payload: {
    companyId: string;
    messages: LlmMessage[];
    tools?: LlmTool[];
    temperature?: number;
    maxTokens?: number;
    streamId?: string;
  }) => void;
  onStreamChunk: (callback: StreamChunkCallback) => void;
  onStreamDone: (callback: StreamDoneCallback) => void;
  removeStreamListeners: () => void;
  /**
   * Per-stream subscription (preferred over the legacy global trio above).
   * Each stream gets its own channel/handlers so a stale or abandoned stream
   * can never deliver chunks into — or wipe the listeners of — another one.
   * Returns an unsubscribe function. Optional for bridges that predate it
   * (e2e stub, older preloads) — the generator falls back to the legacy path.
   */
  subscribeStream?: (
    streamId: string,
    onChunk: StreamChunkCallback,
    onDone: StreamDoneCallback,
  ) => () => void;
  /** Ask the host to abort a live stream early (stops provider traffic). */
  stopStream?: (payload: { streamId: string }) => void;
  listSessions: (payload: { companyId: string; userId: string }) => Promise<IpcResult<AiChatSessionSummary[]>>;
  getSessionMessages: (payload: { companyId: string; sessionId: string }) => Promise<IpcResult<ChatMessage[]>>;
  saveSession: (payload: AiSaveSessionPayload) => Promise<IpcResult<{ sessionId: string }>>;
  renameSession: (payload: { sessionId: string; title: string; companyId: string; userId: string }) => Promise<IpcResult<void>>;
  deleteSession: (payload: { companyId: string; userId: string; sessionId: string }) => Promise<IpcResult<void>>;
  purgeOldSessions: (payload: { companyId: string; userId: string }) => Promise<IpcResult<{ purged: number; purgedBatches?: number; retentionDays: number; keptForever?: boolean }>>;
  batchCreate: (payload: {
    companyId: string; userId: string; title?: string | null; kind?: string;
    sessionId?: string | null; status?: 'pending' | 'draft';
    expectedCount?: number | null; requestHash?: string | null; postRequested?: boolean;
    items: JobBatchItemInput[];
  }) => Promise<IpcResult<{ batchId: string; total: number; inserted: number }>>;
  batchAppend: (payload: { companyId: string; userId: string; batchId: string; items: JobBatchItemInput[] }) => Promise<IpcResult<{ appended: number; deduped: number; total: number; firstSeq: number }>>;
  batchCommit: (payload: { companyId: string; userId: string; batchId: string }) => Promise<IpcResult<{ batchId: string; total: number; expectedCount: number | null }>>;
  batchIndex: (payload: { companyId: string; userId: string; batchId: string }) => Promise<IpcResult<{ seq: number; ref: string | null; idempotencyKey: string }[]>>;
  batchFindTwin: (payload: { companyId: string; userId: string; requestHash?: string | null; idempotencyKey?: string | null; excludeBatchId: string }) => Promise<IpcResult<{ batchId: string; seq: number } | null>>;
  batchClaim: (payload: { companyId: string; userId: string; batchId: string; limit?: number; workerId?: string }) => Promise<IpcResult<JobBatchItem[]>>;
  batchItemDone: (payload: {
    companyId: string; userId: string; batchId: string; itemId: string; resultRef?: string | null;
    resultData?: Record<string, string | number | boolean> | null;
  }) => Promise<IpcResult<{ finalStatus: string | null }>>;
  batchItemFail: (payload: {
    companyId: string; userId: string; batchId: string; itemId: string;
    error?: string; errorCode?: string | null; retryable?: boolean;
  }) => Promise<IpcResult<{ retried: boolean; attempts?: number; skipped?: number; finalStatus?: string | null }>>;
  batchSetStatus: (payload: {
    companyId: string; userId: string; batchId: string; status: 'paused' | 'running' | 'cancelled';
  }) => Promise<IpcResult<{ status: string; skipped: number }>>;
  batchClear: (payload: {
    companyId: string; userId: string;
  }) => Promise<IpcResult<{ cancelled: number; skipped: number; cleared: number }>>;
  batchRetryFailed: (payload: { companyId: string; userId: string; batchId: string }) => Promise<IpcResult<{ requeued: number }>>;
  batchRecover: (payload: { companyId: string; userId: string; batchId: string }) => Promise<IpcResult<{ recoveredFailed: number; recoveredSkipped: number; finalStatus: string | null }>>;
  /**
   * Release claimed-but-unstarted items back to queued WITHOUT burning an
   * attempt — called by the worker on cooperative stop so a resume does not
   * wedge behind live leases (P1 stop-wedge fix). Scoped to OUR workerId:
   * another live worker's leases are never touched.
   */
  batchRelease: (payload: { companyId: string; userId: string; batchId: string; workerId: string; itemIds: string[] }) => Promise<IpcResult<{ released: number }>>;
  batchGet: (payload: { companyId: string; userId: string; batchId: string }) => Promise<IpcResult<JobBatchDetail>>;
  batchList: (payload: { companyId: string; userId: string; status?: string }) => Promise<IpcResult<JobBatchSummary[]>>;
}

declare global {
  interface Window {
    electronAI?: ElectronAI;
  }
}

const NOT_AVAILABLE = 'AI bridge is not available (desktop app required)';

let browserBridgePromise: Promise<typeof import('./browserBridge').browserAiBridge> | null = null;

function loadBrowserBridge() {
  if (!browserBridgePromise) {
    browserBridgePromise = import('./browserBridge').then((m) => m.browserAiBridge);
  }
  return browserBridgePromise;
}

function bridge(): ElectronAI | null {
  if (typeof window !== 'undefined' && window.electronAI) return window.electronAI;
  return null;
}

/**
 * Unique stream id (crypto when available — randomUUID is undefined in
 * insecure browsing contexts, hence the fallback).
 */
function newStreamId(): string {
  try {
    const c = globalThis.crypto as Crypto | undefined;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  } catch { /* fall through to the Math fallback */ }
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Returns the browser-side bridge when running in pure web/PGlite mode
 * (no Electron main process). The browser bridge implements the same
 * surface using the local PGlite DB + direct fetch to the LLM provider.
 */
/**
 * In desktop the main-process bridge (window.electronAI) always exists, but
 * the ACTIVE data backend may be PGlite (the onboarding default). In that
 * mode the users/settings tables live in the renderer's PGlite DB, not in
 * the main-process PG pool — using the main bridge would hit an empty pool
 * and reject every save with "Login required" (no main session was ever
 * created, because authApi.login correctly routed to the adapter).
 * Mirror the auth fix: the main bridge is authoritative ONLY when db mode
 * is 'pg'; otherwise use the browser bridge even inside Electron.
 */
async function resolveEffectiveBridgeOnce(): Promise<ElectronAI | null> {
  const b = bridge();
  if (b) {
    try {
      if (typeof getDbMode === 'function' && getDbMode() !== 'pg') {
        return (await loadBrowserBridge()) as unknown as ElectronAI;
      }
    } catch {
      // getDbMode unavailable in some test mocks — fall through to main
    }
    return b;
  }
  try {
    return (await loadBrowserBridge()) as unknown as ElectronAI;
  } catch {
    return null;
  }
}

// Phase-23: PIN the transport choice for the page session. The choice reads
// the STORED db-mode flag, but the adapter auto-probes and persists 'pg' on
// first acquisition — so per-call resolution could serve a batch's create
// from one backend and its claims from the other (split-brain: the claim
// gate then finds no such batch and the work is silently forgotten). First
// resolution wins until reload; a null (load failure) is NOT pinned so a
// later call can retry.
let effectiveBridgePromise: Promise<ElectronAI | null> | null = null;

async function getEffectiveBridge(): Promise<ElectronAI | null> {
  if (!effectiveBridgePromise) {
    effectiveBridgePromise = resolveEffectiveBridgeOnce();
  }
  const resolved = await effectiveBridgePromise;
  if (!resolved) effectiveBridgePromise = null;
  return resolved;
}export const aiApi = {
  async getConfig(companyId: string): Promise<IpcResult<AiPublicConfig>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.getConfig(companyId);
  },

  async saveConfig(payload: AiSaveConfigPayload): Promise<IpcResult<void>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.saveConfig(payload);
  },

  async testConnection(payload: {
    companyId: string;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  }): Promise<IpcResult<{ model: string }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.testConnection(payload);
  },

  /** Phase-25 live model catalog (GET /models) — free, unmetered listing. */
  async listModels(payload: {
    companyId: string;
    baseUrl?: string;
    apiKey?: string;
  }): Promise<IpcResult<string[]>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    if (!b.listModels) return { success: false, error: 'listModels unavailable on this bridge' };
    return b.listModels(payload);
  },

  async complete(payload: {
    companyId: string;
    messages: LlmMessage[];
    tools?: LlmTool[];
    temperature?: number;
    maxTokens?: number;
  }): Promise<IpcResult<LlmCompletionData>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.complete(payload);
  },

  /**
   * Push-based streaming via async generator.
   * Yields each LlmStreamChunk as it arrives from the main process,
   * then returns { success, error } when the stream completes.
   *
   * Usage:
   *   const gen = aiApi.startStream({ companyId, messages, tools });
   *   for await (const chunk of gen) {
   *     // update UI progressively
   *   }
   */
  startStream(payload: {
    companyId: string;
    messages: LlmMessage[];
    tools?: LlmTool[];
    temperature?: number;
    maxTokens?: number;
  }): AsyncGenerator<LlmStreamChunk, { success: boolean; error?: string }, void> {
    // Unique id per stream: isolates concurrent/stale streams (stop-then-
    // resend, watchdog-abandoned loops) so late chunks from stream A can
    // never land in stream B's queue or end it prematurely.
    const streamId = newStreamId();
    let b: ElectronAI | null = null;
    let done = false;
    let doneResult: { success: boolean; error?: string } = { success: false, error: 'stream ended unexpectedly' };
    const queue: LlmStreamChunk[] = [];
    let resolveNext: ((value: LlmStreamChunk | { __done__: true; result: { success: boolean; error?: string } }) => void) | null = null;
    let unsubscribe: (() => void) | null = null;
    let settled = false;

    const routeChunk = (chunk: LlmStreamChunk) => {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r(chunk);
      } else {
        queue.push(chunk);
      }
    };
    const routeDone = (result: { success: boolean; error?: string }) => {
      done = true;
      doneResult = result;
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ __done__: true, result });
      }
    };
    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (unsubscribe) {
        try { unsubscribe(); } catch { /* ignore */ }
        unsubscribe = null;
      } else if (b) {
        try { b.removeStreamListeners(); } catch { /* ignore */ }
      }
      resolveNext = null;
    };
    // Tell the host to stop provider traffic for an abandoned stream.
    // Fire-and-forget: never block generator teardown on IPC.
    const cancelRemote = () => {
      try { b?.stopStream?.({ streamId }); } catch { /* ignore */ }
    };

    const generator: AsyncGenerator<LlmStreamChunk, { success: boolean; error?: string }, void> = {
      [Symbol.asyncIterator]() {
        return this;
      },
      async next() {
        // Lazily resolve the bridge on first pull (allows async init).
        // Listeners are registered BEFORE startStream so no chunk is missed.
        if (!b) {
          b = await getEffectiveBridge();
          if (!b) {
            return { value: { success: false, error: NOT_AVAILABLE }, done: true } as {
              value: { success: boolean; error?: string };
              done: true;
            };
          }
          if (typeof b.subscribeStream === 'function') {
            unsubscribe = b.subscribeStream(streamId, routeChunk, routeDone);
          } else {
            // Legacy bridges (older preloads, e2e stub): shared channel.
            b.onStreamChunk(routeChunk);
            b.onStreamDone(routeDone);
          }
          b.startStream({ ...payload, streamId });
        }

        while (true) {
          if (queue.length > 0) {
            const chunk = queue.shift()!;
            return { value: chunk, done: false };
          }
          if (done) {
            cleanup();
            return { value: doneResult, done: true } as { value: { success: boolean; error?: string }; done: true };
          }
          const item = await new Promise<LlmStreamChunk | { __done__: true; result: { success: boolean; error?: string } }>(
            (resolve) => { resolveNext = resolve; }
          );
          if ('__done__' in item) {
            cleanup();
            return { value: item.result, done: true };
          }
          return { value: item, done: false };
        }
      },
      async return() {
        cleanup();
        cancelRemote();
        return { value: { success: false, error: 'stream cancelled' }, done: true };
      },
      async throw(err) {
        cleanup();
        cancelRemote();
        return { value: { success: false, error: String(err) }, done: true };
      },
    };

    return generator;
  },

  async listSessions(companyId: string, userId: string): Promise<IpcResult<AiChatSessionSummary[]>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.listSessions({ companyId, userId });
  },

  async getSessionMessages(companyId: string, sessionId: string): Promise<IpcResult<ChatMessage[]>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.getSessionMessages({ companyId, sessionId });
  },

  async saveSession(payload: AiSaveSessionPayload): Promise<IpcResult<{ sessionId: string }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.saveSession(payload);
  },

  async renameSession(params: { sessionId: string; title: string; companyId: string; userId: string }): Promise<IpcResult<void>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.renameSession(params);
  },

  async deleteSession(companyId: string, userId: string, sessionId: string): Promise<IpcResult<void>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.deleteSession({ companyId, userId, sessionId });
  },

  /**
   * PII retention: delete the caller's own sessions older than the
   * retention window (default 90 days; ai.retention_days setting; 0=keep).
   * Called opportunistically when the chat page opens — transcripts carry
   * customer names/balances and must not linger forever.
   */
  async purgeOldSessions(companyId: string, userId: string): Promise<IpcResult<{ purged: number; purgedBatches?: number; retentionDays: number; keptForever?: boolean }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.purgeOldSessions({ companyId, userId });
  },

  // ─── Job queue (ONE approval for MANY tool calls) ────────────────────────
  async batchCreate(payload: {
    companyId: string; userId: string; title?: string | null; kind?: string;
    sessionId?: string | null; status?: 'pending' | 'draft';
    expectedCount?: number | null; requestHash?: string | null; postRequested?: boolean;
    items: JobBatchItemInput[];
  }): Promise<IpcResult<{ batchId: string; total: number; inserted: number }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.batchCreate(payload);
  },

  async batchAppend(payload: { companyId: string; userId: string; batchId: string; items: JobBatchItemInput[] }): Promise<IpcResult<{ appended: number; deduped: number; total: number; firstSeq: number }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    if (!b.batchAppend) return { success: false, error: 'batchAppend unavailable on this bridge' };
    return b.batchAppend(payload);
  },

  async batchCommit(payload: { companyId: string; userId: string; batchId: string }): Promise<IpcResult<{ batchId: string; total: number; expectedCount: number | null }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    if (!b.batchCommit) return { success: false, error: 'batchCommit unavailable on this bridge' };
    return b.batchCommit(payload);
  },

  async batchIndex(companyId: string, userId: string, batchId: string): Promise<IpcResult<{ seq: number; ref: string | null; idempotencyKey: string }[]>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    if (!b.batchIndex) return { success: false, error: 'batchIndex unavailable on this bridge' };
    return b.batchIndex({ companyId, userId, batchId });
  },

  async batchFindTwin(companyId: string, userId: string, requestHash: string | null, idempotencyKey: string | null, excludeBatchId: string): Promise<IpcResult<{ batchId: string; seq: number } | null>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    if (!b.batchFindTwin) return { success: true, data: null };
    return b.batchFindTwin({ companyId, userId, requestHash, idempotencyKey, excludeBatchId });
  },

  async batchClaim(companyId: string, userId: string, batchId: string, limit?: number, workerId?: string): Promise<IpcResult<JobBatchItem[]>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.batchClaim({ companyId, userId, batchId, limit, workerId });
  },

  async batchItemDone(
    companyId: string, userId: string, batchId: string, itemId: string, resultRef?: string | null,
    resultData?: Record<string, string | number | boolean> | null,
  ): Promise<IpcResult<{ finalStatus: string | null }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.batchItemDone({ companyId, userId, batchId, itemId, resultRef, resultData });
  },

  async batchItemFail(
    companyId: string, userId: string, batchId: string, itemId: string,
    error?: string, errorCode?: string | null, retryable?: boolean,
  ): Promise<IpcResult<{ retried: boolean; attempts?: number; skipped?: number; finalStatus?: string | null }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.batchItemFail({ companyId, userId, batchId, itemId, error, errorCode, retryable });
  },

  async batchSetStatus(
    companyId: string, userId: string, batchId: string, status: 'paused' | 'running' | 'cancelled',
  ): Promise<IpcResult<{ status: string; skipped: number }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.batchSetStatus({ companyId, userId, batchId, status });
  },

  async batchClear(
    companyId: string, userId: string,
  ): Promise<IpcResult<{ cancelled: number; skipped: number; cleared: number }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.batchClear({ companyId, userId });
  },

  async batchRetryFailed(companyId: string, userId: string, batchId: string): Promise<IpcResult<{ requeued: number }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.batchRetryFailed({ companyId, userId, batchId });
  },

  async batchRecover(companyId: string, userId: string, batchId: string): Promise<IpcResult<{ recoveredFailed: number; recoveredSkipped: number; finalStatus: string | null }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.batchRecover({ companyId, userId, batchId });
  },

  async batchRelease(companyId: string, userId: string, batchId: string, workerId: string, itemIds: string[]): Promise<IpcResult<{ released: number }>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    if (!b.batchRelease) return { success: true, data: { released: 0 } };
    return b.batchRelease({ companyId, userId, batchId, workerId, itemIds });
  },

  async batchGet(companyId: string, userId: string, batchId: string): Promise<IpcResult<JobBatchDetail>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.batchGet({ companyId, userId, batchId });
  },

  async batchList(companyId: string, userId: string, status?: string): Promise<IpcResult<JobBatchSummary[]>> {
    const b = await getEffectiveBridge();
    if (!b) return { success: false, error: NOT_AVAILABLE };
    return b.batchList({ companyId, userId, status });
  },
};

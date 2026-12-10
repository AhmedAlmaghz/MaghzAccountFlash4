/**
 * Types re-export for the shared plain-JS queue core (Phase-23): the
 * implementation lives in api/_lib/batchQueueCore.js (+ its .d.ts there);
 * this shim keeps the renderer import path './batchQueueCore.js' typed
 * (same pattern as providerPolicy.d.ts beside the shim).
 */
export * from '../../../../api/_lib/batchQueueCore.js';

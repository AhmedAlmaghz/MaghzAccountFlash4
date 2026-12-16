/**
 * JEV metrics — lightweight in-memory telemetry for latency / cost / confidence.
 * No persistence; surfaced in jevDiagnostics for the settings page.
 */

export interface JevCallMetric {
  at: number;
  label: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number; // $0.042 / MTok input, output free
  confidence?: number;
  intent?: string;
  jevUsed: boolean;
}

const MAX_METRICS = 200;
const metrics: JevCallMetric[] = [];

const COST_PER_MTOK = 0.042;
const COST_PER_TOKEN = COST_PER_MTOK / 1_000_000;

export interface JevReportedUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** True when the provider reported usage; false = local floor estimate. */
  reported: boolean;
}

/**
 * Phase-2: prefer the provider-reported `usage` the System One result now
 * carries (`usage.input_tokens`, output free) over the local floor estimate.
 * The estimate remains the fallback only when the transport omitted usage —
 * callers stop inventing magic constants (120, live.length*40, …) whenever
 * the real number is already in hand.
 */
export function jevUsageFromResult(
  result: { usage?: { input_tokens?: unknown; output_tokens?: unknown } | null } | null | undefined,
  fallbackPayload: unknown,
): JevReportedUsage {
  const inputRaw = Number(result?.usage?.input_tokens);
  const outputRaw = Number(result?.usage?.output_tokens);
  if (Number.isFinite(inputRaw) && inputRaw > 0) {
    const inputTokens = Math.floor(inputRaw);
    return {
      inputTokens,
      outputTokens: Number.isFinite(outputRaw) && outputRaw >= 0 ? Math.floor(outputRaw) : 0,
      costUsd: estimateJevCost(inputTokens),
      reported: true,
    };
  }
  const estimated = estimateJevInputTokens(fallbackPayload);
  return { inputTokens: estimated, outputTokens: 0, costUsd: estimateJevCost(estimated), reported: false };
}

/**
 * Honest input-token FLOOR estimate from the serialized state payload
 * (~3.5 chars/token blended AR/EN, same heuristic as engine/usageMeter).
 * Replaces the old per-call-site magic constants (280/260/220…) that were
 * invented numbers; static question instructions are excluded, so this
 * is a floor, never a fabrication presented as provider-reported usage.
 */
export function estimateJevInputTokens(payload: unknown): number {
  try {
    const text = JSON.stringify(payload) ?? '';
    return Math.max(1, Math.ceil(text.length / 3.5));
  } catch {
    return 1;
  }
}

export function recordJevMetric(m: JevCallMetric): void {
  metrics.push(m);
  if (metrics.length > MAX_METRICS) metrics.shift();
  for (const fn of subscribers) {
    try { fn(); } catch { /* subscriber must never break recording */ }
  }
}

type JevMetricsSubscriber = () => void;
const subscribers = new Set<JevMetricsSubscriber>();

/**
 * Live subscription — settings page re-renders its metrics card on every
 * recorded call instead of only after save. Returns unsubscribe.
 */
export function subscribeJevMetrics(fn: JevMetricsSubscriber): () => void {
  subscribers.add(fn);
  return () => { subscribers.delete(fn); };
}

/** Last JEV failure for the diagnostics button (null = none yet). */
let lastError: { label: string; error: string; at: number } | null = null;

export function recordJevError(label: string, error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  lastError = { label, error: msg.slice(0, 300), at: Date.now() };
  for (const fn of subscribers) {
    try { fn(); } catch { /* ignore */ }
  }
}

export function getLastJevError(): { label: string; error: string; at: number } | null {
  return lastError;
}

/** Transport of the last JEV attempt — tells diagnostics which path failed. */
export type JevTransport = 'main-proxy' | 'relay' | 'direct';
let lastTransport: { via: JevTransport; at: number } | null = null;

export function recordJevTransport(via: JevTransport): void {
  lastTransport = { via, at: Date.now() };
}

export function getLastJevTransport(): { via: JevTransport; at: number } | null {
  return lastTransport;
}

/** Human Arabic label for a transport (diagnostics + test button). */
export function jevTransportLabel(via: JevTransport): string {
  if (via === 'main-proxy') return 'عبر العملية الرئيسية';
  if (via === 'relay') return 'عبر مُرحّل نفس المصدر';
  return 'مباشر من الواجهة (معرض لـ CORS)';
}

/** Whether the RUNNING app's preload exposes the JEV proxy (rebuild check). */
export function isJevProxyAvailable(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.electronAI?.jevSystemOne === 'function';
  } catch {
    return false;
  }
}

/** True when running inside Electron at all (vs pure browser web). */
export function isElectronShell(): boolean {
  try {
    return typeof window !== 'undefined' && !!window.electronAI;
  } catch {
    return false;
  }
}

export function clearJevErrors(): void {
  lastError = null;
}

/** Last JEV-routed intent for the diagnostics button (null = none yet). */
let lastRoute: { intent: string; confidence: number; latencyMs: number; at: number } | null = null;

export function recordJevRoute(intent: string, confidence: number, latencyMs: number): void {
  lastRoute = { intent, confidence, latencyMs, at: Date.now() };
  for (const fn of subscribers) {
    try { fn(); } catch { /* ignore */ }
  }
}

export function getLastJevRoute(): { intent: string; confidence: number; latencyMs: number; at: number } | null {
  return lastRoute;
}

export function getJevMetrics(): JevCallMetric[] {
  return [...metrics];
}

export function getJevMetricsSummary(): {
  totalCalls: number;
  jevCalls: number;
  fallbackCalls: number;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
  totalCostUsd: number;
  totalTokens: number;
  avgConfidence: number | null;
} {
  const totalCalls = metrics.length;
  const jevCalls = metrics.filter((m) => m.jevUsed).length;
  const fallbackCalls = totalCalls - jevCalls;
  const jevLatencies = metrics.filter((m) => m.jevUsed).map((m) => m.latencyMs).sort((a, b) => a - b);
  const avgLatencyMs = jevLatencies.length ? jevLatencies.reduce((a, b) => a + b, 0) / jevLatencies.length : null;
  // Nearest-rank p95: index ceil(0.95*n)-1 (floor(n*0.95) overshoots by one
  // from n=100 up and was the audit's flagged off-by-one).
  const p95LatencyMs = jevLatencies.length
    ? jevLatencies[Math.max(0, Math.ceil(jevLatencies.length * 0.95) - 1)]
    : null;
  const totalCostUsd = metrics.reduce((a, m) => a + m.costUsd, 0);
  const totalTokens = metrics.reduce((a, m) => a + m.inputTokens + m.outputTokens, 0);
  const confidences = metrics.filter((m) => m.confidence != null).map((m) => m.confidence as number);
  const avgConfidence = confidences.length ? confidences.reduce((a, b) => a + b, 0) / confidences.length : null;
  return { totalCalls, jevCalls, fallbackCalls, avgLatencyMs, p95LatencyMs, totalCostUsd, totalTokens, avgConfidence };
}

export function estimateJevCost(inputTokens: number): number {
  return inputTokens * COST_PER_TOKEN;
}

export function clearJevMetrics(): void {
  metrics.length = 0;
}

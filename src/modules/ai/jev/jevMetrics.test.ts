import { describe, it, expect, beforeEach } from 'vitest';
import {
  recordJevError,
  getLastJevError,
  recordJevMetric,
  getJevMetricsSummary,
  clearJevMetrics,
  jevUsageFromResult,
  estimateJevCost,
} from './jevMetrics';

beforeEach(() => clearJevMetrics());

describe('jevMetrics errors', () => {
  it('records the last JEV error for diagnostics', () => {
    recordJevError('jev-health', new Error('LLM provider error (401): invalid key'));
    const last = getLastJevError();
    expect(last?.label).toBe('jev-health');
    expect(last?.error).toContain('401');
  });

  it('keeps only the latest error', () => {
    recordJevError('a', 'first');
    recordJevError('b', 'second');
    expect(getLastJevError()?.error).toBe('second');
  });

  it('fallback metrics carry zero JEV cost', () => {
    const before = getJevMetricsSummary().totalCostUsd;
    recordJevMetric({ at: Date.now(), label: 'search-all', latencyMs: 5, inputTokens: 0, outputTokens: 0, costUsd: 0, jevUsed: false });
    expect(getJevMetricsSummary().totalCostUsd).toBe(before);
  });

  // ── Phase-2: reported usage wins over the floor estimate ───────────────
  it('jevUsageFromResult prefers provider-reported tokens and costs input only', () => {
    const reported = jevUsageFromResult(
      { usage: { input_tokens: 1000, output_tokens: 7 } },
      { text: 'x'.repeat(100) },
    );
    expect(reported).toEqual({
      inputTokens: 1000,
      outputTokens: 7,
      costUsd: estimateJevCost(1000),
      reported: true,
    });
  });

  it('jevUsageFromResult falls back to the floor estimate when usage is absent', () => {
    const fallback = jevUsageFromResult(null, { text: 'مرحبا بالعالم' });
    expect(fallback.reported).toBe(false);
    expect(fallback.inputTokens).toBeGreaterThan(0);
    expect(fallback.costUsd).toBe(estimateJevCost(fallback.inputTokens));
    const zero = jevUsageFromResult({ usage: { input_tokens: 0, output_tokens: 0 } }, { text: 'hi' });
    expect(zero.reported).toBe(false);
  });

  it('p95 latency uses the nearest-rank index', () => {
    // 100 samples 1..100 → nearest-rank p95 is the 95th value (index 94).
    for (let i = 1; i <= 100; i++) {
      recordJevMetric({ at: i, label: 'x', latencyMs: i, inputTokens: 0, outputTokens: 0, costUsd: 0, jevUsed: true });
    }
    expect(getJevMetricsSummary().p95LatencyMs).toBe(95);
    expect(getJevMetricsSummary().avgLatencyMs).toBeCloseTo(50.5);
  });
});

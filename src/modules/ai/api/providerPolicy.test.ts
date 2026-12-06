import { describe, it, expect } from 'vitest';
import {
  REQUEST_TIMEOUT_MS,
  STREAM_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  providerCallCap,
  isTransientProviderError,
  isTransientProviderStatus,
  buildFailoverPlan,
} from './providerPolicy.js';

/**
 * Phase-2 behavioral parity gate for the shared transport policy core:
 * Electron main and the browser bridge import THIS module, so pinning its
 * behavior here pins both transports (replacing substring drift checks).
 */
describe('providerPolicy (shared core)', () => {
  it('timeouts: 90s completion / 110s stream (below 120s watchdog) / 30s test', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(90000);
    expect(STREAM_TIMEOUT_MS).toBe(110000);
    expect(STREAM_TIMEOUT_MS).toBeLessThan(120000);
    expect(TEST_TIMEOUT_MS).toBe(30000);
  });

  it('providerCallCap: 0 disables, missing/invalid falls back, fractions floor', () => {
    expect(providerCallCap('0')).toBe(0);
    expect(providerCallCap('-5')).toBe(-5);
    expect(providerCallCap(undefined)).toBe(120);
    expect(providerCallCap('')).toBe(120);
    expect(providerCallCap('abc')).toBe(120);
    expect(providerCallCap('60')).toBe(60);
    expect(providerCallCap('59.9')).toBe(59);
    expect(providerCallCap(undefined, 7)).toBe(7);
  });

  it('transient classification: statuses and texts (AR+EN), fail-fast otherwise', () => {
    expect(isTransientProviderStatus(429)).toBe(true);
    expect(isTransientProviderStatus(503)).toBe(true);
    expect(isTransientProviderStatus(529)).toBe(true);
    expect(isTransientProviderStatus(401)).toBe(false);
    expect(isTransientProviderStatus(404)).toBe(false);

    expect(isTransientProviderError('LLM provider error (429): rate limit')).toBe(true);
    expect(isTransientProviderError('انتهت مهلة الاتصال بالمزود')).toBe(true);
    expect(isTransientProviderError('fetch failed ECONNRESET')).toBe(true);
    expect(isTransientProviderError('LLM provider error (401): unauthorized')).toBe(false);
    expect(isTransientProviderError('model not found: gemini-9.9')).toBe(false);
    expect(isTransientProviderError(null)).toBe(false);
    expect(isTransientProviderError(undefined)).toBe(false);
    expect(isTransientProviderError('')).toBe(false);
  });

  it('buildFailoverPlan: builds once, refuses unconfigured/same-endpoint', () => {
    const primary = { baseUrl: 'https://api.openai.com/v1/', model: 'gpt-4o-mini', apiKey: 'k1', label: 'api.openai.com' };
    const plan = buildFailoverPlan(primary, {
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      model: 'gemini-3.5-flash-lite',
      apiKey: 'k2',
    });
    expect(plan?.fallback.model).toBe('gemini-3.5-flash-lite');
    expect(plan?.fallback.label).toBe('generativelanguage.googleapis.com');

    // Same endpoint (host+model) → no failover (engine retry owns it).
    expect(buildFailoverPlan(primary, { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'k9' })).toBeNull();
    // Missing pieces → null.
    expect(buildFailoverPlan(primary, { baseUrl: '', model: 'm', apiKey: 'k' })).toBeNull();
    expect(buildFailoverPlan(primary, { baseUrl: 'https://x.example/v1', model: 'm' })).toBeNull();
    expect(buildFailoverPlan(null, { baseUrl: 'https://x.example/v1', model: 'm', apiKey: 'k' })).toBeNull();
    expect(buildFailoverPlan(primary, null)).toBeNull();
  });
});

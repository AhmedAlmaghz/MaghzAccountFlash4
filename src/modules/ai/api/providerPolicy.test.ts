import { describe, it, expect } from 'vitest';
import {
  REQUEST_TIMEOUT_MS,
  STREAM_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  providerCallCap,
  isTransientProviderError,
  isTransientProviderStatus,
  buildFailoverPlan,
  transientStatusMessage,
  isReasoningModel,
  buildChatCompletionBody,
  resolveDefaultModel,
  ghostModelFamily,
  extractModelIds,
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

  // ── Phase-25 ──────────────────────────────────────────────────────────

  it('transient statuses now include 500/502/524 (gateway blips)', () => {
    expect(isTransientProviderStatus(500)).toBe(true);
    expect(isTransientProviderStatus(502)).toBe(true);
    expect(isTransientProviderStatus(524)).toBe(true);
    expect(isTransientProviderStatus(400)).toBe(false);
  });

  it('isReasoningModel: o-series + gpt-5 (incl. vendor-prefixed ids)', () => {
    expect(isReasoningModel('o3-mini')).toBe(true);
    expect(isReasoningModel('o1')).toBe(true);
    expect(isReasoningModel('gpt-5')).toBe(true);
    expect(isReasoningModel('gpt-5-chat')).toBe(true);
    expect(isReasoningModel('openai/o3-mini')).toBe(true);
    expect(isReasoningModel('gpt-4o-mini')).toBe(false);
    expect(isReasoningModel('gemini-3.5-flash-lite')).toBe(false);
    expect(isReasoningModel('')).toBe(false);
  });

  it('buildChatCompletionBody: legacy shape for classic models', () => {
    const body = buildChatCompletionBody({
      model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.2, maxTokens: 10240,
    });
    expect(body).toMatchObject({ model: 'gpt-4o-mini', temperature: 0.2, max_tokens: 10240 });
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it('buildChatCompletionBody: reasoning models get max_completion_tokens, NO temperature', () => {
    const body = buildChatCompletionBody({
      model: 'o3-mini', messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.2, maxTokens: 10240, reasoningEffort: 'medium',
    });
    expect(body.max_completion_tokens).toBe(10240);
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body.reasoning_effort).toBe('medium');
  });

  it('buildChatCompletionBody: stream adds stream_options only when supported', () => {
    const on = buildChatCompletionBody({ model: 'm', messages: [], stream: true });
    expect(on.stream).toBe(true);
    expect(on.stream_options).toEqual({ include_usage: true });
    const off = buildChatCompletionBody({ model: 'm', messages: [], stream: true, supportsStreamOptions: false });
    expect(off).not.toHaveProperty('stream_options');
  });

  it('resolveDefaultModel: explicit wins, then host preset, then global', () => {
    const presets = { 'api.openai.com': 'gpt-4o-mini', 'generativelanguage.googleapis.com': 'gemini-3.5-flash-lite' };
    expect(resolveDefaultModel({ model: 'custom-x', baseUrl: 'https://api.openai.com/v1', presetDefaults: presets, globalDefault: 'gemini-3.5-flash-lite' })).toBe('custom-x');
    expect(resolveDefaultModel({ model: '', baseUrl: 'https://api.openai.com/v1', presetDefaults: presets, globalDefault: 'gemini-3.5-flash-lite' })).toBe('gpt-4o-mini');
    expect(resolveDefaultModel({ model: null, baseUrl: 'https://unknown.example/v1', presetDefaults: presets, globalDefault: 'gemini-3.5-flash-lite' })).toBe('gemini-3.5-flash-lite');
  });

  it('ghostModelFamily flags never-existed families only', () => {
    expect(ghostModelFamily('gemini-2.0-flash')).toBe('gemini-2.*');
    expect(ghostModelFamily('google/gemini-1.5-pro')).toBe('gemini-1.*');
    expect(ghostModelFamily('gemini-3.5-flash-lite')).toBeNull();
    expect(ghostModelFamily('gpt-4o-mini')).toBeNull();
    expect(ghostModelFamily('')).toBeNull();
  });

  it('transientStatusMessage: shared Arabic mapping by status (Phase-27)', () => {
    expect(transientStatusMessage(429)).toContain('429');
    expect(transientStatusMessage(503)).toContain('503');
    expect(transientStatusMessage(500)).toContain('500');
    expect(transientStatusMessage(502)).toContain('502');
    expect(transientStatusMessage(524)).toContain('524');
    expect(transientStatusMessage(401)).toBeNull();
    expect(transientStatusMessage(404)).toBeNull();
    expect(transientStatusMessage(200)).toBeNull();
  });

  it('extractModelIds normalizes the three catalog shapes + dedupes + caps', () => {
    expect(extractModelIds({ data: [{ id: 'a' }, { id: 'b' }, { id: 'a' }, {}] })).toEqual(['a', 'b']);
    expect(extractModelIds({ models: ['x', 'y'] })).toEqual(['x', 'y']);
    expect(extractModelIds([{ id: 'solo' }])).toEqual(['solo']);
    expect(extractModelIds(null)).toEqual([]);
    expect(extractModelIds({ data: 'nope' })).toEqual([]);
    const big = extractModelIds({ data: Array.from({ length: 600 }, (_, i) => ({ id: `m-${i}` })) });
    expect(big).toHaveLength(500);
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  PROVIDER_PRESETS,
  buildFailoverPlan,
  getProviderPreset,
  isTransientProviderError,
  isTransientProviderStatus,
  providerLinkForBaseUrl,
  resolveProviderId,
  validateModelForProvider,
} from './providers';

/**
 * B1: provider registry — one preset table shared by the settings UI and
 * the bridge validation (previously three drifting copies).
 */
describe('provider registry (B1)', () => {
  it('every preset id is rendered by AiSettingsPage and labelled in i18n', () => {
    const page = readFileSync(resolve(__dirname, '../components/AiSettingsPage.tsx'), 'utf-8');
    expect(page).toContain('PROVIDER_PRESETS');
    const root = resolve(__dirname, '../../../..');
    const ar = JSON.parse(readFileSync(resolve(root, 'src/core/i18n/ar.json'), 'utf-8'));
    const en = JSON.parse(readFileSync(resolve(root, 'src/core/i18n/en.json'), 'utf-8'));
    for (const p of PROVIDER_PRESETS) {
      expect(ar.ai.settings.presets[p.id], `ar label for ${p.id}`).toBeTruthy();
      expect(en.ai.settings.presets[p.id], `en label for ${p.id}`).toBeTruthy();
    }
  });

  it('gemini preset mirrors the pinned DEFAULT consts (no silent drift)', () => {
    const root = resolve(__dirname, '../../../..');
    const bridge = readFileSync(resolve(root, 'src/modules/ai/api/browserBridge.ts'), 'utf-8');
    const main = readFileSync(resolve(root, 'electron/aiHandler.js'), 'utf-8');
    const gemini = getProviderPreset('gemini');
    for (const src of [bridge, main]) {
      expect(src).toContain(`const DEFAULT_BASE_URL = '${gemini.baseUrl}/'`);
      expect(src).toContain(`const DEFAULT_MODEL = '${gemini.defaultModel}'`);
    }
  });

  // FREE CHOICE (2026-12-13): transports must NOT carry a host allow-list —
  // the user may point at any provider endpoint. Pinned negatively so the
  // gate cannot silently come back.
  it('transports carry no host allow-list (free endpoint choice)', () => {
    const root = resolve(__dirname, '../../../..');
    const bridge = readFileSync(resolve(root, 'src/modules/ai/api/browserBridge.ts'), 'utf-8');
    const main = readFileSync(resolve(root, 'electron/aiHandler.js'), 'utf-8');
    for (const src of [bridge, main]) {
      expect(src).not.toContain('DEFAULT_PROVIDER_HOSTS');
      expect(src).not.toContain('AI_ALLOWED_HOSTS');
      expect(src).not.toContain('غير مسموح به');
      expect(src).toContain('function isLocalHttpHost');
    }
    // Preset hosts remain the default-model resolution keys in both maps.
    for (const p of PROVIDER_PRESETS) {
      for (const host of p.hosts) {
        expect(bridge).toContain(`'${host}':`);
        expect(main).toContain(`'${host}':`);
      }
    }
  });

  it('every hosted preset carries a direct https API-key creation link', () => {
    for (const p of PROVIDER_PRESETS) {
      if (p.id === 'custom') continue;
      expect(p.apiKeyUrl, `${p.id} apiKeyUrl`).toMatch(/^https:\/\//);
    }
    expect(providerLinkForBaseUrl('https://api.deepseek.com/v1')).toBe('https://platform.deepseek.com/api_keys');
    expect(providerLinkForBaseUrl('https://api.anthropic.com/v1')).toBe('https://console.anthropic.com/settings/keys');
    expect(providerLinkForBaseUrl('https://generativelanguage.googleapis.com/v1beta/openai')).toBe(
      'https://aistudio.google.com/app/apikey',
    );
    expect(providerLinkForBaseUrl('')).toBeNull();
  });

  it('resolves providers by base-url host', () => {
    expect(resolveProviderId('https://generativelanguage.googleapis.com/v1beta/openai/')).toBe('gemini');
    expect(resolveProviderId('https://api.openai.com/v1')).toBe('openai');
    expect(resolveProviderId('https://api.anthropic.com/v1')).toBe('anthropic');
    expect(resolveProviderId('https://openrouter.ai/api/v1')).toBe('openrouter');
    expect(resolveProviderId('https://api.groq.com/openai/v1')).toBe('groq');
    expect(resolveProviderId('https://api.deepseek.com/v1')).toBe('deepseek');
    expect(resolveProviderId('https://api.mistral.ai/v1')).toBe('mistral');
    expect(resolveProviderId('https://api.together.xyz/v1')).toBe('together');
    expect(resolveProviderId('https://api.x.ai/v1')).toBe('xai');
    expect(resolveProviderId('http://localhost:11434/v1')).toBe('ollama');
    expect(resolveProviderId('https://llm.example.com/v1')).toBe('custom');
    expect(resolveProviderId('')).toBe('custom');
    expect(resolveProviderId('not-a-url')).toBe('custom');
  });

  it('accepts empty model (provider default) for every provider', () => {
    for (const p of PROVIDER_PRESETS) {
      expect(validateModelForProvider(p.id, '').ok).toBe(true);
      expect(validateModelForProvider(p.id, undefined).ok).toBe(true);
    }
  });

  // FREE CHOICE (2026-12-13): no client-side model gate anywhere — every
  // name is accepted as-is for every provider; the provider's own ping is
  // the only validator. Formerly-rejected shapes stay accepted forever.
  it('accepts ANY model name for ANY provider (free choice, no gate)', () => {
    const names = [
      'gemini-3.5-flash-lite',
      'gemini-2.0-flash', // formerly "never existed" — now the user's call
      'gemini-1.5-pro',
      'gpt-4o-mini',
      'claude-sonnet-4-5',
      'deepseek-reasoner',
      'qwen/qwen3-32b',
      'moonshotai/kimi-k2-instruct',
      'qwen2.5:14b',
      'not a model!!',
      'anything-at-all',
    ];
    for (const p of PROVIDER_PRESETS) {
      for (const name of names) {
        expect(validateModelForProvider(p.id, name).ok, `${p.id}:${name}`).toBe(true);
      }
    }
    expect(validateModelForProvider('unknown-id', 'whatever').ok).toBe(true);
    expect(validateModelForProvider(null, 'whatever').ok).toBe(true);
  });
});

describe('provider failover plan (B3)', () => {
  const primary = {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.5-flash-lite',
    apiKey: 'sk-primary',
    label: 'generativelanguage.googleapis.com',
  };

  it('classifies transient statuses and errors (and only those)', () => {
    expect(isTransientProviderStatus(429)).toBe(true);
    expect(isTransientProviderStatus(503)).toBe(true);
    expect(isTransientProviderStatus(529)).toBe(true);
    expect(isTransientProviderStatus(401)).toBe(false);
    expect(isTransientProviderStatus(404)).toBe(false);
    // Phase-25: gateway/server blips (500/502/524) classify transient —
    // deliberately expanding the old 429/503/529-only set.
    expect(isTransientProviderStatus(500)).toBe(true);
    expect(isTransientProviderStatus(502)).toBe(true);
    expect(isTransientProviderStatus(524)).toBe(true);
    expect(isTransientProviderStatus(400)).toBe(false);
    expect(isTransientProviderError('LLM provider error (503): overloaded')).toBe(true);
    expect(isTransientProviderError('انتهت مهلة الاتصال بمزود الذكاء الاصطناعي (timeout)')).toBe(true);
    expect(isTransientProviderError('LLM provider error (401): invalid key')).toBe(false);
    expect(isTransientProviderError('invalid temperature')).toBe(false);
    expect(isTransientProviderError(null)).toBe(false);
  });

  it('builds a plan when the fallback is fully configured and different', () => {
    const plan = buildFailoverPlan(primary, {
      baseUrl: 'https://api.openai.com/v1/',
      model: 'gpt-4o-mini',
      apiKey: 'sk-fallback',
    });
    expect(plan?.fallback.label).toBe('api.openai.com');
    expect(plan?.fallback.model).toBe('gpt-4o-mini');
    expect(plan?.primary).toBe(primary);
  });

  it('refuses failover when fallback is missing, partial, or identical', () => {
    expect(buildFailoverPlan(primary, null)).toBeNull();
    expect(buildFailoverPlan(null, { baseUrl: 'https://x/v1', model: 'm', apiKey: 'k' })).toBeNull();
    expect(buildFailoverPlan(primary, { baseUrl: '', model: 'm', apiKey: 'k' })).toBeNull();
    expect(buildFailoverPlan(primary, { baseUrl: 'https://api.openai.com/v1', model: '', apiKey: 'k' })).toBeNull();
    expect(buildFailoverPlan(primary, { baseUrl: 'https://api.openai.com/v1', model: 'm', apiKey: '' })).toBeNull();
    // Same endpoint (host case-insensitive, trailing slash ignored) = engine retry territory, not failover.
    expect(
      buildFailoverPlan(primary, {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
        model: 'gemini-3.5-flash-lite',
        apiKey: 'sk-other',
      }),
    ).toBeNull();
    // Same host but different model IS a valid failover (quota per model).
    expect(
      buildFailoverPlan(primary, {
        baseUrl: primary.baseUrl,
        model: 'gemini-3.7-flash',
        apiKey: 'sk-other',
      }),
    ).not.toBeNull();
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./jevClient', () => ({
  jevSystemOne: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  getJevConfig: vi.fn(),
}));
vi.mock('./jevConfig', () => ({
  getJevConfig: mocks.getJevConfig,
}));

import {
  detectExplicitPostIntentWithJev,
  interpretJevPostIntent,
} from './jevPostIntent';
import { jevSystemOne } from './jevClient';

const enabledConfig = {
  enabled: true,
  apiKey: 'ts_test',
  guardEnabled: true,
  routerEnabled: false,
  model: 'jev-latest',
  baseUrl: 'https://api.typesafe.ai',
};

function answers(choice: string, confidence: number, negation: number) {
  return {
    answers: {
      intent: { choice, confidence, probabilities: { [choice]: confidence } },
      negation: { noul: negation },
    },
    usage: { input_tokens: 321, output_tokens: 0 },
    model: 'jev-test',
  };
}

describe('interpretJevPostIntent (pure thresholds)', () => {
  it('adds posting permission only at high confidence with low negation', () => {
    expect(interpretJevPostIntent({
      intent: { choice: 'post', confidence: 0.75 },
      negation: { noul: 0.34 },
    })).toEqual({ postRequested: true, confidence: 0.75, negationScore: 0.34 });

    expect(interpretJevPostIntent({
      intent: { choice: 'post', confidence: 0.749 },
      negation: { noul: 0 },
    })?.postRequested).toBe(false);
    expect(interpretJevPostIntent({
      intent: { choice: 'post', confidence: 0.99 },
      negation: { noul: 0.35 },
    })?.postRequested).toBe(false);
    expect(interpretJevPostIntent({
      intent: { choice: 'draft', confidence: 0.99 },
      negation: { noul: 0 },
    })?.postRequested).toBe(false);
  });

  it('negation at or above the veto threshold always wins', () => {
    expect(interpretJevPostIntent({
      intent: { choice: 'post', confidence: 1 },
      negation: { noul: 0.6 },
    })).toEqual({ postRequested: false, confidence: 1, negationScore: 0.6 });
  });

  it('returns null for unusable answers so callers keep the deterministic verdict', () => {
    expect(interpretJevPostIntent(null)).toBeNull();
    expect(interpretJevPostIntent(undefined)).toBeNull();
    expect(interpretJevPostIntent({})).toBeNull();
    expect(interpretJevPostIntent({ intent: 'post' })).toBeNull();
  });
});

describe('detectExplicitPostIntentWithJev', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getJevConfig.mockResolvedValue(enabledConfig);
  });

  it('deterministic explicit posting phrases never wait on JEV', async () => {
    const outcome = await detectExplicitPostIntentWithJev('co1', 'رحّل الفاتورة الآن');
    expect(outcome).toEqual({ postRequested: true, source: 'deterministic', jevUsed: false });
    expect(mocks.getJevConfig).not.toHaveBeenCalled();
    expect(jevSystemOne).not.toHaveBeenCalled();
  });

  it('semantic paraphrase missed by the regex can be approved by JEV', async () => {
    vi.mocked(jevSystemOne).mockResolvedValue(answers('post', 0.9, 0.05) as never);
    const outcome = await detectExplicitPostIntentWithJev('co1', 'اعتمدها نهائياً');
    expect(outcome).toEqual({
      postRequested: true,
      source: 'jev',
      jevUsed: true,
      confidence: 0.9,
      negationScore: 0.05,
    });
    expect(jevSystemOne).toHaveBeenCalledOnce();
  });

  it('JEV negation veto keeps the fail-safe draft verdict', async () => {
    vi.mocked(jevSystemOne).mockResolvedValue(answers('post', 0.99, 0.61) as never);
    const outcome = await detectExplicitPostIntentWithJev('co1', 'اعتمدها نهائياً');
    expect(outcome.postRequested).toBe(false);
    expect(outcome.source).toBe('jev');
    expect(outcome.negationScore).toBe(0.61);
  });

  it('disabled JEV and JEV misses both fall back to draft without throwing', async () => {
    mocks.getJevConfig.mockResolvedValue({ ...enabledConfig, enabled: false });
    await expect(detectExplicitPostIntentWithJev('co1', 'اعتمدها نهائياً'))
      .resolves.toEqual({ postRequested: false, source: 'fallback', jevUsed: false });
    expect(jevSystemOne).not.toHaveBeenCalled();

    mocks.getJevConfig.mockResolvedValue(enabledConfig);
    vi.mocked(jevSystemOne).mockResolvedValue(null as never);
    await expect(detectExplicitPostIntentWithJev('co1', 'اعتمدها نهائياً'))
      .resolves.toEqual({ postRequested: false, source: 'fallback', jevUsed: false });

    // Even an unexpected transport rejection must degrade to draft —
    // this stamp runs before the send preamble and must never break it.
    vi.mocked(jevSystemOne).mockRejectedValue(new Error('transport exploded'));
    await expect(detectExplicitPostIntentWithJev('co1', 'اعتمدها نهائياً'))
      .resolves.toEqual({ postRequested: false, source: 'fallback', jevUsed: false });
  });
});

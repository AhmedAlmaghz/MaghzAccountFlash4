import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  startStream: vi.fn(),
}));

vi.mock('../api', () => ({
  aiApi: { complete: mocks.complete, startStream: mocks.startStream },
}));

import { drainStreamingStage, type StreamStageDeps } from './streamStage';
import type { LlmMessage } from '../types';

async function* fakeGen(chunks: unknown[], doneValue?: unknown) {
  for (const c of chunks) yield c as never;
  return doneValue;
}

const FALLBACK_OK = { success: true, data: { content: 'fallback-answer' } };

function fakeDeps(overrides: Partial<StreamStageDeps> = {}) {
  const deps: StreamStageDeps = {
    companyId: 'co1',
    touchProgress: vi.fn(),
    buildMessages: () => [{ role: 'user', content: 'x' } as LlmMessage],
    consumeAbort: vi.fn(() => false),
    addMessage: vi.fn(() => 'ph-1'),
    updateMessageContent: vi.fn(),
    removeMessage: vi.fn(),
    ...overrides,
  };
  return deps;
}

type Responded = {
  outcome: 'responded';
  response: { success: boolean; data?: { content?: unknown }; error?: string };
  streamingId: string | null;
  streamedContent: boolean;
};
const asResponded = (o: unknown) => o as Responded;
const contentChunk = (content: string) => ({ type: 'content', content });

describe('drainStreamingStage flow (Phase-17 extraction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.complete.mockResolvedValue(FALLBACK_OK);
  });

  it('happy stream: chunks reconstructed, placeholder kept as the bubble, no fallback', async () => {
    mocks.startStream.mockReturnValue(
      fakeGen([contentChunk('مرحبا '), contentChunk('بالعالم')], { success: true }),
    );
    const deps = fakeDeps();
    const out = asResponded(await drainStreamingStage(deps, [{ function: { name: 'a.tool' } } as never]));
    expect(out.outcome).toBe('responded');
    expect(out.response.success).toBe(true);
    expect(String(out.response.data?.content)).toContain('مرحبا بالعالم');
    expect(out.streamingId).toBe('ph-1');
    expect(out.streamedContent).toBe(true);
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(deps.removeMessage).not.toHaveBeenCalled();
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'assistant', kind: 'text', content: '' }),
    );
  });

  it('failed done-result: placeholder removed, flags reset, honest fallback answer', async () => {
    mocks.startStream.mockReturnValue(
      fakeGen([contentChunk('جزئي')], { success: false, error: 'provider aborted' }),
    );
    const deps = fakeDeps();
    const out = asResponded(await drainStreamingStage(deps, []));
    expect(deps.removeMessage).toHaveBeenCalledWith('ph-1');
    expect(out.streamingId).toBeNull();
    expect(out.streamedContent).toBe(false);
    expect(out.response.data?.content).toBe('fallback-answer');
    expect(mocks.complete).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'co1', temperature: 0.2, tools: undefined }),
    );
  });

  it('empty stream: placeholder removed, fallback serves (tools omitted when none advertised)', async () => {
    mocks.startStream.mockReturnValue(fakeGen([], { success: true }));
    const deps = fakeDeps();
    const out = asResponded(await drainStreamingStage(deps, []));
    expect(deps.removeMessage).toHaveBeenCalledWith('ph-1');
    expect(out.response.data?.content).toBe('fallback-answer');
    expect(mocks.complete.mock.calls[0][0].tools).toBeUndefined();
  });

  it('mid-stream throw: placeholder removed, fallback serves', async () => {
    async function* throwing() {
      yield contentChunk('x') as never;
      throw new Error('ipc died');
    }
    mocks.startStream.mockReturnValue(throwing());
    const deps = fakeDeps();
    const out = asResponded(await drainStreamingStage(deps, []));
    expect(deps.removeMessage).toHaveBeenCalledWith('ph-1');
    expect(out.streamingId).toBeNull();
    expect(out.response.data?.content).toBe('fallback-answer');
  });

  it('fallback itself fails: never-throws contract yields an honest failed response', async () => {
    mocks.startStream.mockReturnValue(fakeGen([], { success: true }));
    mocks.complete.mockResolvedValue(null); // deadline-null -> completeFallback throws
    const deps = fakeDeps();
    const out = asResponded(await drainStreamingStage(deps, []));
    expect(out.response.success).toBe(false);
    expect(out.response.error).toContain('مهلة 90 ثانية');
    // Empty-stream path falls into the catch, which retries the fallback once.
    expect(mocks.complete).toHaveBeenCalledTimes(2);
  });

  it('stop pressed mid-stream: partial finalized on the placeholder, stopped outcome, no fallback', async () => {
    mocks.startStream.mockReturnValue(
      fakeGen([contentChunk('abc'), contentChunk('def')], { success: true }),
    );
    const consumeAbort = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const deps = fakeDeps({ consumeAbort });
    const out = await drainStreamingStage(deps, []);
    expect(out).toEqual({ outcome: 'stopped' });
    expect(mocks.complete).not.toHaveBeenCalled();
    const updates = vi.mocked(deps.updateMessageContent).mock.calls;
    expect(updates.some((c) => c[0] === 'ph-1' && c[1] === 'abc')).toBe(true);
    expect(updates.some((c) => String(c[1]).includes('def'))).toBe(false);
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('أوقفت التوليد') }),
    );
  });

  it('startStream itself throws: no placeholder ever created, fallback serves', async () => {
    mocks.startStream.mockImplementation(() => { throw new Error('no ipc'); });
    const deps = fakeDeps();
    const out = asResponded(await drainStreamingStage(deps, []));
    expect(deps.addMessage).not.toHaveBeenCalled();
    expect(deps.removeMessage).not.toHaveBeenCalled();
    expect(out.streamingId).toBeNull();
    expect(out.response.data?.content).toBe('fallback-answer');
  });
});

import { describe, expect, it } from 'vitest';
import { MAX_COMPLETION_TOKENS, STREAM_TOTAL_TIMEOUT_MS, reconstructResponseFromChunks } from './streaming';
import type { LlmStreamChunk } from '../types';

/**
 * Slice-1 equivalence lock: the production reconstructor moved verbatim
 * from chatEngine.ts into ./streaming. These tests pin the production
 * import directly (the older streamingReconstructor.test.ts exercises a
 * local mirror only).
 */
describe('streaming slice-1 equivalence', () => {
  it('concatenates content deltas', () => {
    const chunks: LlmStreamChunk[] = [
      { type: 'content', content: 'مرحبا ' },
      { type: 'content', content: 'بك' },
    ];
    expect(reconstructResponseFromChunks(chunks).content).toBe('مرحبا بك');
  });

  it('accumulates split tool-call name+args', () => {
    const chunks: LlmStreamChunk[] = [
      { type: 'tool_call_delta', toolCall: { index: 0, id: 'call_1', function: { name: 'sales.' } } },
      { type: 'tool_call_delta', toolCall: { index: 0, function: { name: 'create' } } },
      { type: 'tool_call_delta', toolCall: { index: 0, function: { arguments: '{"a":1}' } } },
    ];
    const out = reconstructResponseFromChunks(chunks);
    expect(out.toolCalls).toHaveLength(1);
    expect(out.toolCalls[0].name).toBe('sales.create');
    expect(out.toolCalls[0].arguments).toEqual({ a: 1 });
  });

  it('separates parallel calls sharing one index by id', () => {
    const chunks: LlmStreamChunk[] = [
      { type: 'tool_call_delta', toolCall: { index: 0, id: 'a', function: { name: 'x.one' } } },
      { type: 'tool_call_delta', toolCall: { index: 0, id: 'b', function: { name: 'x.two' } } },
    ];
    expect(reconstructResponseFromChunks(chunks).toolCalls).toHaveLength(2);
  });

  it('keeps streaming budgets intact', () => {
    expect(MAX_COMPLETION_TOKENS).toBe(10240);
    expect(STREAM_TOTAL_TIMEOUT_MS).toBe(120_000);
  });

  it('carries the provider usage from the finish chunk (token budget must work)', () => {
    const chunks: LlmStreamChunk[] = [
      { type: 'content', content: 'ok' },
      {
        type: 'finish',
        finishReason: 'stop',
        usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 },
      },
    ];
    expect(reconstructResponseFromChunks(chunks).usage).toEqual({
      prompt_tokens: 1200,
      completion_tokens: 80,
      total_tokens: 1280,
    });
  });

  it('still returns null usage when the provider omits it', () => {
    const chunks: LlmStreamChunk[] = [{ type: 'content', content: 'ok' }];
    expect(reconstructResponseFromChunks(chunks).usage).toBeNull();
  });

  it('flags textTruncated when a text answer is cut off at the output ceiling (finish length, no tool calls)', () => {
    const chunks: LlmStreamChunk[] = [
      { type: 'content', content: 'تقرير جزئي…' },
      { type: 'finish', finishReason: 'length' },
    ];
    const out = reconstructResponseFromChunks(chunks);
    expect(out.finishReason).toBe('length');
    expect(out.toolCalls).toHaveLength(0);
    expect(out.textTruncated).toBe(true);
  });

  it('does not flag textTruncated when tool calls are present (finish length covered by argsTruncated)', () => {
    const chunks: LlmStreamChunk[] = [
      { type: 'tool_call_delta', toolCall: { index: 0, id: 'call_1', function: { name: 'sales.create', arguments: '{"a":1}' } } },
      { type: 'finish', finishReason: 'length' },
    ];
    const out = reconstructResponseFromChunks(chunks);
    expect(out.toolCalls).toHaveLength(1);
    expect(out.textTruncated).toBeUndefined();
  });

  it('preserves usage carried on a usage-only finish chunk (no finishReason)', () => {
    const chunks: LlmStreamChunk[] = [
      { type: 'content', content: 'ok' },
      { type: 'finish', finishReason: 'stop', usage: null },
      {
        type: 'finish',
        usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 },
      },
    ];
    const out = reconstructResponseFromChunks(chunks);
    expect(out.finishReason).toBe('stop');
    expect(out.usage).toEqual({
      prompt_tokens: 1200,
      completion_tokens: 80,
      total_tokens: 1280,
    });
  });
});

import { describe, it, expect } from 'vitest';
import { buildWireMessages } from './wireMessages';
import type { LlmMessage } from '../types';

const tc = (id: string, name: string, sig?: string): LlmMessage['tool_calls'] => [
  {
    id,
    type: 'function',
    function: {
      name,
      arguments: '{}',
      ...(sig ? { thought_signature: sig } : {}),
    },
  } as LlmMessage['tool_calls'][number],
];

describe('buildWireMessages (Phase-3 extraction)', () => {
  it('propagates a thought_signature onto every tool call', () => {
    const history: LlmMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'أنشئ فاتورة' },
      { role: 'assistant', content: '', tool_calls: tc('a', 'sales.create_invoice', 'sig-1') },
      { role: 'tool', content: '{"ok":true}', tool_call_id: 'a' },
      { role: 'assistant', content: '', tool_calls: tc('b', 'sales.post_invoice') },
      { role: 'tool', content: '{"ok":true}', tool_call_id: 'b' },
    ];
    const wire = buildWireMessages(history);
    const bCall = wire.find((m) => m.tool_calls?.some((c) => c.id === 'b'))?.tool_calls?.[0];
    expect(bCall?.function.thought_signature).toBe('sig-1');
    // Pairs kept intact on the signature path (no flattening).
    expect(wire.filter((m) => m.role === 'tool')).toHaveLength(2);
  });

  it('flattens tool pairs into assistant text when no signature exists', () => {
    const history: LlmMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'ابحث' },
      { role: 'assistant', content: '', tool_calls: tc('a', 'search.customers') },
      { role: 'tool', content: '{"matches":[]}', tool_call_id: 'a' },
    ];
    const wire = buildWireMessages(history);
    expect(wire.some((m) => m.role === 'tool')).toBe(false);
    const flat = wire.find((m) => m.role === 'assistant' && String(m.content).includes('[TOOL_RESULT: search.customers]'));
    expect(flat).toBeDefined();
    expect(String(flat?.content)).toContain('"matches":[]');
    // Trailing assistant turn gets the synthetic user continuation (Gemini alternation).
    expect(wire[wire.length - 1].role).toBe('user');
  });

  it('keeps plain conversations untouched (no tool calls)', () => {
    const history: LlmMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'مرحبا' },
      { role: 'assistant', content: 'أهلا' },
    ];
    expect(buildWireMessages(history)).toEqual(history);
  });

  it('does not mutate the input history', () => {
    const history: LlmMessage[] = [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', tool_calls: tc('b', 'sales.post_invoice') },
    ];
    const before = JSON.stringify(history);
    buildWireMessages(history);
    expect(JSON.stringify(history)).toBe(before);
  });
});

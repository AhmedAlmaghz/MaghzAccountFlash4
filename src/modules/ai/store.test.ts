import { describe, it, expect, beforeEach } from 'vitest';
import { useAiStore } from './store';

/**
 * Phase-1 store guard: streaming flushes must not re-render the whole
 * conversation when nothing changed, and a real change must copy only the
 * touched bubble (sibling memoization depends on object identity).
 */
describe('useAiStore streaming updates', () => {
  beforeEach(() => {
    useAiStore.getState().clearMessages();
  });

  function seedTwo() {
    useAiStore.getState().addMessage({ role: 'user', kind: 'text', content: 'سؤال' });
    const assistantId = useAiStore.getState().addMessage({
      role: 'assistant',
      kind: 'tool',
      content: '',
      toolCall: {
        callId: 'c1',
        toolName: 'sales.get_invoices',
        label: 'فواتير',
        args: {},
        status: 'executing',
        dangerLevel: 'read',
      },
    });
    return assistantId;
  }

  it('updateMessageContent with identical content preserves the array reference', () => {
    const id = seedTwo();
    useAiStore.getState().updateMessageContent(id, 'نص أول');
    const before = useAiStore.getState().messages;
    useAiStore.getState().updateMessageContent(id, 'نص أول');
    expect(useAiStore.getState().messages).toBe(before);
  });

  it('updateMessageContent copies the array and only the changed bubble', () => {
    const id = seedTwo();
    const before = useAiStore.getState().messages;
    useAiStore.getState().updateMessageContent(id, 'نص جديد');
    const after = useAiStore.getState().messages;
    expect(after).not.toBe(before);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
    expect(after[1].content).toBe('نص جديد');
  });

  it('updateMessageContent for an unknown id is a no-op', () => {
    seedTwo();
    const before = useAiStore.getState().messages;
    useAiStore.getState().updateMessageContent('missing', 'x');
    expect(useAiStore.getState().messages).toBe(before);
  });

  it('updateToolCall with an identical patch preserves references', () => {
    const id = seedTwo();
    const before = useAiStore.getState().messages;
    useAiStore.getState().updateToolCall(id, { status: 'executing', label: 'فواتير' });
    expect(useAiStore.getState().messages).toBe(before);
    useAiStore.getState().updateToolCall(id, { status: 'success' });
    const after = useAiStore.getState().messages;
    expect(after).not.toBe(before);
    expect(after[1].toolCall?.status).toBe('success');
    expect(after[0]).toBe(before[0]);
  });

  it('setProcessing with the same value keeps the state object', () => {
    const before = useAiStore.getState();
    useAiStore.getState().setProcessing(false);
    expect(useAiStore.getState()).toBe(before);
  });
});
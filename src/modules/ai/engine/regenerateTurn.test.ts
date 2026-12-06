import { describe, it, expect, vi } from 'vitest';
import {
  findLastUserTextIndex,
  historyCutLength,
  regenerateLastTurn,
  type RegenerateDeps,
} from './regenerateTurn';

const msg = (role: string, kind = 'text', content: unknown = '') => ({ role, kind, content });

describe('findLastUserTextIndex', () => {
  it('finds the last user text turn, skipping assistant/tool turns after it', () => {
    const messages = [
      msg('user', 'text', 'أولاً'),
      msg('assistant', 'text', 'رد'),
      msg('user', 'text', 'أعد الصياغة'),
      msg('assistant', 'tool', ''),
    ];
    expect(findLastUserTextIndex(messages)).toBe(2);
  });

  it('skips user turns that are not text (attachment bubbles)', () => {
    const messages = [
      msg('user', 'text', 'سؤال'),
      msg('user', 'tool', ''),
    ];
    expect(findLastUserTextIndex(messages)).toBe(0);
  });

  it('returns -1 when no user text turn exists', () => {
    expect(findLastUserTextIndex([msg('assistant'), msg('assistant', 'tool')])).toBe(-1);
    expect(findLastUserTextIndex([])).toBe(-1);
  });
});

describe('historyCutLength', () => {
  it('cuts from the last user turn, preserving the system prompt', () => {
    expect(historyCutLength([
      { role: 'system' }, { role: 'user' }, { role: 'assistant' },
    ])).toBe(1);
    expect(historyCutLength([
      { role: 'system' }, { role: 'user' }, { role: 'assistant' },
      { role: 'user' }, { role: 'tool' },
    ])).toBe(3);
  });

  it('user turn at index 0 without a system prompt cuts to empty', () => {
    expect(historyCutLength([{ role: 'user' }, { role: 'assistant' }])).toBe(0);
  });

  it('no user turn keeps the whole history', () => {
    expect(historyCutLength([{ role: 'system' }, { role: 'assistant' }])).toBe(2);
    expect(historyCutLength([])).toBe(0);
  });
});

function fakeDeps(overrides: Partial<RegenerateDeps> = {}) {
  const deps: RegenerateDeps = {
    isProcessing: () => false,
    hasPendingWrites: () => false,
    messages: () => [
      msg('user', 'text', 'سجل فاتورة للعميل أحمد'),
      msg('assistant', 'text', 'تم'),
    ],
    truncateMessages: vi.fn(),
    history: () => [{ role: 'system' }, { role: 'user' }, { role: 'assistant' }],
    setHistoryLength: vi.fn(),
    send: vi.fn(async () => {}),
    ...overrides,
  };
  return deps;
}

describe('regenerateLastTurn flow', () => {
  it('happy path: truncates transcript + history, re-sends the same text', async () => {
    const deps = fakeDeps();
    await expect(regenerateLastTurn(deps)).resolves.toBe(true);
    expect(deps.truncateMessages).toHaveBeenCalledWith(0);
    expect(deps.setHistoryLength).toHaveBeenCalledWith(1);
    expect(deps.send).toHaveBeenCalledWith('سجل فاتورة للعميل أحمد');
  });

  it('busy processing: no-op', async () => {
    const deps = fakeDeps({ isProcessing: () => true });
    await expect(regenerateLastTurn(deps)).resolves.toBe(false);
    expect(deps.truncateMessages).not.toHaveBeenCalled();
    expect(deps.send).not.toHaveBeenCalled();
  });

  it('pending write confirmations: no-op (cards must resolve first)', async () => {
    const deps = fakeDeps({ hasPendingWrites: () => true });
    await expect(regenerateLastTurn(deps)).resolves.toBe(false);
    expect(deps.send).not.toHaveBeenCalled();
  });

  it('no previous user turn: no-op', async () => {
    const deps = fakeDeps({ messages: () => [msg('assistant', 'text', 'أهلاً')] });
    await expect(regenerateLastTurn(deps)).resolves.toBe(false);
    expect(deps.truncateMessages).not.toHaveBeenCalled();
  });

  it('blank last user text: no-op without truncating', async () => {
    const deps = fakeDeps({
      messages: () => [msg('user', 'text', '   '), msg('assistant', 'text', 'رد')],
    });
    await expect(regenerateLastTurn(deps)).resolves.toBe(false);
    expect(deps.truncateMessages).not.toHaveBeenCalled();
    expect(deps.send).not.toHaveBeenCalled();
  });
});

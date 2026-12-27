/**
 * wireMessages — build the exact wire message array for a provider call
 * (Phase-3 extraction from chatEngine.buildMessages; pure: history in,
 * wire out, no engine state).
 *
 * Clones each message and its tool_calls to avoid mutating history. If ANY
 * tool_call across the window has thought_signature, ALL tool_calls get it
 * (Gemini requires it on every functionCall when using tools). If NO
 * signature exists anywhere, tool_call+tool-result pairs are flattened
 * into single assistant text messages so Gemini does not 400, and the
 * model can see executed results (preventing duplicate re-calls).
 * Media parts are pruned to the latest user turn (pruneMediaForWire).
 */
import type { LlmMessage } from '../types';
import { llmTextOf, pruneMediaForWire } from './llmParts';

export function buildWireMessages(history: LlmMessage[]): LlmMessage[] {

  // First pass: find any thought_signature across all (windowed) assistant messages
  let globalTs: string | undefined;
  let hasAnyToolCalls = false;
  for (const m of history) {
    if (m.tool_calls && m.tool_calls.length > 0) {
      hasAnyToolCalls = true;
      for (const call of m.tool_calls) {
        if (call.function?.thought_signature) {
          globalTs = String(call.function.thought_signature);
          break;
        }
      }
      if (globalTs) break;
    }
  }

  // ── Thread-safe path (thought_signature available) ──────────────
  if (globalTs || !hasAnyToolCalls) {
    return pruneMediaForWire(history.map((message) => {
      const tool_calls = message.tool_calls?.map((call) => {
        const fn = { ...call.function };
        if (globalTs && !fn.thought_signature) {
          fn.thought_signature = globalTs;
        }
        return { ...call, function: fn };
      });
      return { ...message, tool_calls };
    }));
  }

  // ── Thought-signature absent → flatten tool_call+tool pairs ────
  // Each assistant(tool_calls) + tool(...) pair is merged into a single
  // assistant text message so Gemini sees only user/assistant turns.
  const result: LlmMessage[] = [];
  let pendingPreText: string | null = null;   // text before the tool_calls
  let pendingCallNames: string[] | null = null; // function names to merge

  for (const m of history) {
    if (!m || typeof m.role !== 'string') continue;
    if (m.role === 'tool') {
      // Pair with the preceding assistant tool_call message
      const names = pendingCallNames?.join(', ') ?? 'tools';
      const resultText = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      const text = pendingPreText
        ? `${pendingPreText}\n\n[TOOL_RESULT: ${names}]\n${resultText}`
        : `[TOOL_RESULT: ${names}]\n${resultText}`;
      result.push({ role: 'assistant', content: text });
      pendingPreText = null;
      pendingCallNames = null;
      continue;
    }

    if (m.tool_calls && m.tool_calls.length > 0) {
      try {
        pendingPreText = llmTextOf(m.content);
      } catch {
        pendingPreText = null;
      }
      pendingCallNames = m.tool_calls.map((tc) => tc.function?.name ?? 'tool');
      continue;
    }

    // Normal user / assistant text message
    result.push({ ...m, tool_calls: undefined });
  }

  // Unpaired tool calls at the very end (shouldn't happen, but be safe)
  if (pendingCallNames) {
    const tail = pendingPreText
      ? `${pendingPreText}\n\n[TOOL_CALLED: ${pendingCallNames.join(', ')} — لم يتم إرجاع نتيجة بعد]`
      : `[TOOL_CALLED: ${pendingCallNames.join(', ')} — لم يتم إرجاع نتيجة بعد]`;
    result.push({ role: 'assistant', content: tail });
  }

  // Gemini rejects requests ending with an assistant ("model") turn.
  // If the last message is assistant, append a synthetic user turn so
  // the alternation is preserved. Written in English so it never nudges a
  // French/English/Spanish conversation back into Arabic.
  if (result.length > 0 && result[result.length - 1].role === 'assistant') {
    result.push({ role: 'user', content: 'Continue from where you stopped, keeping the established reply language.' });
  }

  return pruneMediaForWire(result);
}

/**
 * Insert a tool result RIGHT AFTER its partner assistant(tool_calls)
 * message (pure: returns a new array, input untouched). Providers require
 * the tool response to immediately follow its tool_call; the partner is
 * located scanning back for the exact callId; fallback = tail append.
 */
export function insertToolResultAfterPartner(history: LlmMessage[], callId: string, content: string): LlmMessage[] {
  const msg: LlmMessage = { role: 'tool', content, tool_call_id: callId };
  const out = [...history];
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (m.role !== 'assistant') continue;
    const calls = (m as { tool_calls?: Array<{ id?: string }> }).tool_calls;
    if (Array.isArray(calls) && calls.some((tc) => tc && tc.id === callId)) {
      out.splice(i + 1, 0, msg);
      return out;
    }
  }
  out.push(msg);
  return out;
}

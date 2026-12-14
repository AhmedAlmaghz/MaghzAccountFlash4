/**
 * historyRestore — rebuild LLM turns from persisted ChatMessages
 * (Phase-10 extraction from chatEngine.restoreHistorySync; pure).
 * Attachments survive as metadata + extractedText: the same authoritative
 * context blocks the original send used are rebuilt so file extractions
 * remain visible after the binary expired. Tool cards reconstruct the
 * assistant(tool_calls)+tool(result) pair with status-appropriate content
 * (error guidance re-attached so a retried "استمر" sees the fixHint).
 */
import type { ChatMessage, LlmMessage } from '../types';
import { attachmentContextBlock } from './llmParts';
import { classifyToolError, renderErrorGuidance } from './errorTaxonomy';

export function buildRestoredTurns(messages: ChatMessage[]): LlmMessage[] {
  const history: LlmMessage[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg.role !== 'string') continue;
    if (msg.role === 'user' && msg.kind === 'text') {
      // Attachments survive reload as metadata + extractedText — rebuild the
      // same authoritative context blocks the original send used, so the LLM
      // still sees file extractions after the binary expired.
      let content: string | null = String(msg.content ?? '');
      if (msg.attachments && msg.attachments.length > 0) {
        try {
          const blocks = msg.attachments
            .filter((a) => a && a.name && a.kind)
            .map((a) => attachmentContextBlock(a.name, a.kind, a.extractedText));
          content = [msg.content, ...blocks].filter(Boolean).join('\n\n');
        } catch {
          // attachment block is best-effort
        }
      }
      history.push({ role: 'user', content });
    } else if (msg.role === 'assistant' && msg.kind === 'text') {
      if (msg.content) history.push({ role: 'assistant', content: String(msg.content) });
    } else if (msg.role === 'assistant' && msg.kind === 'error') {
      if (msg.content) history.push({ role: 'assistant', content: String(msg.content) });
    } else if (msg.role === 'assistant' && msg.kind === 'tool' && msg.toolCall) {
      const tc = msg.toolCall;
      // Skip cards that never reached the LLM (should not happen after
      // normalization, but guard anyway). Normalized stale cards become
      // rejected/error and ARE kept — the LLM must see the outcome.
      // Reconstruct the two-part sequence: assistant(tool_calls) + tool(result)
      history.push({
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: tc.callId,
            type: 'function',
            function: {
              name: tc.toolName,
              arguments: JSON.stringify(tc.args ?? {}),
              ...(tc.thoughtSignature ? { thought_signature: tc.thoughtSignature } : {}),
            },
          },
        ],
      });
      let toolContent: string;
      if (tc.status === 'success') {
        toolContent = tc.resultSummary || '✅ تم بنجاح';
      } else if (tc.status === 'error') {
        const base = tc.resultSummary || 'خطأ غير معروف';
        // Re-attach structured guidance so the LLM sees the same help the
        // live runLoop injected — otherwise retried "استمر" has no fixHint.
        try {
          const cls = classifyToolError(base);
          toolContent = `خطأ: ${base}\n${renderErrorGuidance(cls)}`;
        } catch {
          toolContent = `خطأ: ${base}`;
        }
      } else if (tc.status === 'rejected') {
        toolContent = 'تم رفض العملية من المستخدم. لا تحاول التنفيذ مرة أخرى.';
      } else {
        // pending-confirmation / executing are normalized on load, but handle
        toolContent = tc.resultSummary
          ? `خطأ: ${tc.resultSummary}`
          : 'انتهت الجلسة قبل تأكيد العملية — لم تُنفّذ';
      }
      history.push({ role: 'tool', content: toolContent, tool_call_id: tc.callId });
    }
  }

  return history;
}

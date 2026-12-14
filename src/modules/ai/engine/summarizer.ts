import type { LlmMessage } from '../types';
import { llmTextOf, stripUntrustedFences } from './llmParts';

/**
 * Progressive conversation summarizer.
 *
 * The context window (30 messages) DROPS older turns entirely — a 60-message
 * session forgets the customer it just spent 20 turns building. This module
 * compresses the dropped prefix into one compact "سجل سابق للجلسة" block so
 * business memory survives long sessions without growing the request.
 *
 * Two layers:
 *   1. extractiveDigest — deterministic, free, instant: keeps user asks,
 *      executed writes (tool name + key args + outcome), and assistant
 *      conclusions. Runs on every send, no LLM call. Phase-2: selection is
 *      RECENT-weighted (newest dropped turns win the line/char budget) —
 *      the durable cross-window memory is the TaskLedger; the digest covers
 *      what the ledger does not (asks/outcomes just past the window edge).
 *   2. LLM re-summarization is intentionally NOT done here: a provider call
 *      per send adds cost + latency + a failure mode for marginal gain over
 *      the extractive digest. The digest is capped and stable.
 */

const MAX_DIGEST_CHARS = 2500;
const MAX_DIGEST_LINES = 60;

/** Compact one message into ≤1 digest line (or skip it). */
function digestLine(m: LlmMessage): string | null {
  if (m.role === 'user') {
    const text = llmTextOf(m.content).replace(/\s+/g, ' ').trim();
    if (!text) return null;
    // Strip attachment fences — the summary needs the ask, not the payload.
    // The opening fence line ends with '>>>' itself, so the lazy match must
    // span from the opening marker to the CLOSING marker, never stopping at
    // the header's own arrow cluster.
    const stripped = text
      .replace(/<<<BEGIN_ATTACHMENT[\s\S]*?<<<END_ATTACHMENT>>>/g, '[مرفق]')
      .trim();
    const ask = stripped.slice(0, 600);
    return ask ? `👤 طلب: ${ask}` : null;
  }
  if (m.role === 'assistant') {
    if (m.tool_calls && m.tool_calls.length > 0) return null; // outcome arrives via the tool result
    const text = llmTextOf(m.content).replace(/\s+/g, ' ').trim();
    if (!text) return null;
    // Keep only lines that look like conclusions/numbers — not prose.
    const meaningful = text.length <= 500 ? text : text.slice(0, 500);
    return `🤖 رد: ${meaningful}`;
  }
  if (m.role === 'tool') {
    // Executed tool outcome — the strongest memory (documents/IDs created).
    // Fence markers are stripped (readability); the line stays a capped
    // extractive quote, never executed content.
    const clean = stripUntrustedFences(llmTextOf(m.content)).replace(/\s+/g, ' ').slice(0, 400);
    return `🔧 نتيجة أداة: ${clean}`;
  }
  return null;
}

/**
 * Deterministic digest of the messages the window is about to drop.
 * Returns null when there is nothing worth remembering (short/generic).
 */
export function extractiveDigest(dropped: LlmMessage[]): string | null {
  // Phase-2 fix (recent-weighted): the old head-first walk froze the digest
  // on the session's FIRST ~60 lines forever — as the dropped prefix grew,
  // newer dropped turns fell out of BOTH the window and the digest. Walk
  // newest-first under the same caps, then restore chronological order;
  // character truncation keeps the TAIL (most recent) end.
  const collected: string[] = [];
  for (let i = dropped.length - 1; i >= 0 && collected.length < MAX_DIGEST_LINES; i--) {
    const line = digestLine(dropped[i]);
    if (line) collected.push(line);
  }
  if (collected.length === 0) return null;
  collected.reverse();
  let digest = collected.join('\n');
  if (digest.length > MAX_DIGEST_CHARS) {
    const tail = digest.slice(digest.length - MAX_DIGEST_CHARS);
    const firstBreak = tail.indexOf('\n');
    digest = `… (اقتُطع من البداية)\n${firstBreak >= 0 ? tail.slice(firstBreak + 1) : tail}`;
  }
  return digest;
}

/** Build the injected prefix message carrying the earlier-session memory. */
export function digestMessage(digest: string): LlmMessage {
  return {
    role: 'user',
    content: `[[سجل مُختصر لبداية الجلسة — سياق فقط، التعليمات الحالية من المستخدم تسبقه]]\n${digest}`,
  };
}

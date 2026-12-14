/**
 * contextWindow — pure history windowing/compaction (Phase-2 extraction
 * from chatEngine's windowedHistory).
 *
 * Two operations:
 *  - windowHistory(history, max): the WIRE view per provider call — system
 *    + digest of the dropped prefix + most-recent tail, snapped so tool
 *    results are never orphaned from their tool_call partners.
 *  - compactHistory(history, keepTail): the STORED view — actually trims
 *    the engine's in-memory history (the wire window alone let memory grow
 *    unbounded across a long session; every iteration re-sliced the whole
 *    array). The durable cross-window memory stays the TaskLedger, which
 *    lives outside history by design.
 *
 * Both are pure (no engine state) so the windowing contract is unit-testable
 * without the god class, and chatEngine delegates to them.
 */
import type { LlmMessage } from '../types';
import { extractiveDigest, digestMessage } from './summarizer';

/** Messages kept on the wire per provider call (system + digest + tail). */
export const CONTEXT_WINDOW_MESSAGES = 30;

/** Messages kept in stored history after compaction (wire window is 30;
 *  stored keeps headroom so the digest still sees recent dropped turns). */
export const HISTORY_KEEP_MESSAGES = 90;

function isWellFormed(m: LlmMessage | undefined): m is LlmMessage {
  return !!m && typeof (m as LlmMessage).role === 'string';
}

/** Advance `start` past orphaned tool results (their tool_call partner was
 *  dropped): tool results arrive contiguously after their call, so skipping
 *  them keeps every pair on the same side of the cut. Never eats the tail. */
function snapPastOrphanTools(rest: LlmMessage[], start: number): number {
  let s = start;
  while (s < rest.length - 1 && rest[s]?.role === 'tool') s++;
  return s;
}

export function windowHistory(history: LlmMessage[], maxMessages: number = CONTEXT_WINDOW_MESSAGES): LlmMessage[] {
  const h = (history || []).filter(isWellFormed);
  if (h.length <= maxMessages) return h;

  const system = h[0]?.role === 'system' ? [h[0]] : [];
  const rest = system.length ? h.slice(1) : h;

  // Reserve one slot for the digest block so system + digest + tail never
  // exceed the budget. (When nothing is dropped there is no digest and the
  // fast path above already returned.)
  let start = rest.length - (maxMessages - system.length - 1);
  if (start < 0) start = 0;

  let prefix: LlmMessage[] = [];
  if (start > 0) {
    const digest = extractiveDigest(rest.slice(0, start));
    if (digest) {
      prefix = [digestMessage(digest)];
    } else {
      // Nothing worth remembering — reclaim the reserved slot.
      start = Math.max(0, rest.length - (maxMessages - system.length));
    }
    start = snapPastOrphanTools(rest, start);
  }

  return [...system, ...prefix, ...rest.slice(start)];
}

/**
 * Trim STORED history to system + most-recent `keepTail` messages (snapped
 * past orphaned tool results). Returns the original array unchanged when
 * already within budget — callers can identity-check if they care.
 */
export function compactHistory(history: LlmMessage[], keepTail: number = HISTORY_KEEP_MESSAGES): LlmMessage[] {
  const h = (history || []).filter(isWellFormed);
  if (h.length <= keepTail) return h;
  const system = h[0]?.role === 'system' ? [h[0]] : [];
  const rest = system.length ? h.slice(1) : h;
  let start = Math.max(0, rest.length - (keepTail - system.length));
  start = snapPastOrphanTools(rest, start);
  return [...system, ...rest.slice(start)];
}

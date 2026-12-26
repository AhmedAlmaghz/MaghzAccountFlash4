import type { ChatMessage } from '../types';

/**
 * stepVisibility — pure segmentation of a conversation into "thinking
 * steps" vs "final deliverables" for ONE user turn at a time.
 *
 * Directive (2026-12-27): the user wants the RESULT they asked for, full
 * stop — intermediate search/read steps and mid-turn narration are folded
 * away by default, and can be re-shown on demand ("show work steps").
 *
 * Definitions, per turn (messages between two user messages):
 *  - intermediateTextIds: assistant text that is FOLLOWED by a tool call in
 *    the same turn (mid-turn narration like "سأبحث عن…"). The turn's final
 *    text (no tool after it) is the answer and never intermediate.
 *  - finalReportIds: the LAST report-bearing tool message of the turn.
 *    Earlier report cards in the same turn are intermediate data fetches.
 *
 * Error messages are never classified hidden here — failures always show.
 */
export interface StepVisibility {
  intermediateTextIds: Set<string>;
  finalReportIds: Set<string>;
}

export function computeStepVisibility(messages: ChatMessage[]): StepVisibility {
  const intermediateTextIds = new Set<string>();
  const finalReportIds = new Set<string>();

  let pendingTextIds: string[] = [];
  let turnReportIds: string[] = [];

  const flushTurn = () => {
    const last = turnReportIds[turnReportIds.length - 1];
    if (last) finalReportIds.add(last);
    turnReportIds = [];
    pendingTextIds = [];
  };

  for (const msg of messages) {
    if (msg.role === 'user') {
      flushTurn();
      continue;
    }
    if (msg.role !== 'assistant') continue;

    if (msg.toolCall) {
      // Any narration queued before this tool call is a thinking step.
      for (const id of pendingTextIds) intermediateTextIds.add(id);
      pendingTextIds = [];
      if (msg.toolCall.report) turnReportIds.push(msg.id);
      continue;
    }
    if (msg.kind === 'text' && msg.content) {
      pendingTextIds.push(msg.id);
    }
  }
  flushTurn();

  return { intermediateTextIds, finalReportIds };
}

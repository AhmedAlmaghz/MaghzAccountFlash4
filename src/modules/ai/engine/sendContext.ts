/**
 * sendContext — deterministic per-send context assembly (Phase-8 extraction
 * from chatEngine.send; pure string shaping, no engine state).
 *
 * Produces the three artifacts the send preamble needs:
 *  - entityBlockText: the pre-resolved entity block (renderEntityBlock) —
 *    rides ONLY in the model context turn.
 *  - correctionMsg: the UI bubble (entity block ± dialect note, + slots).
 *  - modelContext: entity block + planner slots + missing-field directive,
 *    delivered to the LLM history as its own user-role context turn.
 *
 * The split is the Phase-0 P0-1 lesson: system-prompt rules tell the model
 * the resolved IDs are "final and binding" — they must be IN the history
 * it reads, not only in a UI bubble it never sees.
 */
import { renderEntityBlock, type ResolvedEntity } from './entityService';
import { renderPlannedSlots, type PlannedRequest } from './requestPlanner';

export interface SendContextAssembly {
  entityBlockText: string | null;
  slotsHint: string | null;
  missingDirective: string | null;
  /** UI bubble text (null when nothing was corrected/extracted). */
  correctionMsg: string | null;
  /** Model-context turn body (null when there is nothing deterministic). */
  modelContext: string | null;
}

const DIALECT_NOTE = (count: number): string =>
  `🔍 **تمت معالجة طلبك تلقائياً:**\n- **لهجة**: تم توحيد ${count} مصطلحاً محلياً بالمصطلح النظامي لضمان فهم دقيق\n\n_تم تحديث طلبك بالمصطلحات الصحيحة._`;

export function assembleSendContext(args: {
  wantsSearch: boolean;
  resolved: ResolvedEntity[] | null;
  planned: PlannedRequest;
  dialectChangedCount: number;
}): SendContextAssembly {
  const { wantsSearch, resolved, planned, dialectChangedCount } = args;

  let entityBlockText: string | null = null;
  let correctionMsg: string | null = null;
  if (wantsSearch && resolved && resolved.length > 0) {
    const block = renderEntityBlock(resolved);
    entityBlockText = block;
    if (block) {
      correctionMsg = dialectChangedCount > 0
        ? block.replace(
          '⚡ **حلّ الكيانات تلقائياً:**\n',
          `⚡ **حلّ الكيانات تلقائياً:**\n- **لهجة**: تم توحيد ${dialectChangedCount} مصطلحاً محلياً بالمصطلح النظامي لضمان فهم دقيق\n`,
        )
        : block;
    } else if (dialectChangedCount > 0) {
      correctionMsg = DIALECT_NOTE(dialectChangedCount);
    }
  } else if (dialectChangedCount > 0) {
    correctionMsg = DIALECT_NOTE(dialectChangedCount);
  }

  // Planner slots: extracted lines/date/cash hint for the first write.
  // The report-read directive rides ONLY in the model context — surfacing
  // the full plan as a UI bubble on every report request was pure noise
  // (the card itself is the visible output).
  const slotsHint = renderPlannedSlots(planned);
  if (slotsHint && planned.plan === 'single-write') {
    correctionMsg = correctionMsg ? `${correctionMsg}\n\n${slotsHint}` : slotsHint;
  }

  // Planner 'ask' wiring: missing scalars ride as an authoritative
  // ask-don't-guess directive (execution-level validation stays the hard
  // gate for truly absent amounts/journal legs).
  const missingDirective =
    planned.plan === 'ask' && planned.missing.length > 0
      ? `⚠️ **حقول ناقصة في الطلب**: ${planned.missing.map((m) => m.questionAr).join('؛ ')} — إن لم تظهر قيمتها من كتلة الحل أعلاه أو سياق المحادثة أو بطاقة الصنف، اسأل المستخدم سؤالاً واحداً عنها أولاً، ولا تخمّنها أبداً قبل عرض أي بطاقة كتابة.`
      : null;

  const modelContext =
    entityBlockText || slotsHint || missingDirective
      ? [entityBlockText, slotsHint, missingDirective].filter(Boolean).join('\n\n')
      : null;

  return { entityBlockText, slotsHint, missingDirective, correctionMsg, modelContext };
}

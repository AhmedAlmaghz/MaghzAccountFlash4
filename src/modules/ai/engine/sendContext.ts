/**
 * sendContext — deterministic per-send model-only context assembly.
 *
 * Canonical reference language: English. This context is appended to the
 * model's user turn inside <system_context> — it is NEVER emitted as a fake
 * assistant bubble in the UI (`correctionMsg` stays null so users see only the
 * assistant's real answer, without raw UUID dumps or internal instructions).
 */
import { renderEntityBlock, type ResolvedEntity } from './entityService';
import { renderPlannedSlots, type PlannedRequest } from './requestPlanner';

export interface SendContextAssembly {
  entityBlockText: string | null;
  slotsHint: string | null;
  missingDirective: string | null;
  /** Reserved for explicit UI corrections — null by default (no machinery bubbles). */
  correctionMsg: string | null;
  /** Model-context body to ride inside the user turn's <system_context> block. */
  modelContext: string | null;
}

export function assembleSendContext(args: {
  wantsSearch: boolean;
  resolved: ResolvedEntity[] | null;
  planned: PlannedRequest;
  dialectChangedCount: number;
}): SendContextAssembly {
  const { wantsSearch, resolved, planned } = args;

  const entityBlockText =
    wantsSearch && resolved && resolved.length > 0
      ? renderEntityBlock(resolved)
      : null;

  const slotsHint = renderPlannedSlots(planned);

  const missingDirective =
    planned.plan === 'ask' && planned.missing.length > 0
      ? [
          `<missing_inputs>`,
          `The deterministic planner found missing required write inputs: ${planned.missing.map((m) => m.questionEn ?? m.questionAr).join('; ')}.`,
          `If a value is already present in the resolution block, extracted slots, conversation history or item-card defaults, use it. Otherwise ask ONE concise question for the missing inputs in the user's reply language. Never invent missing quantities, amounts or journal legs. Do not call write tools with guessed values.`,
          `</missing_inputs>`,
        ].join('\n')
      : null;

  const modelContext =
    entityBlockText || slotsHint || missingDirective
      ? [entityBlockText, slotsHint, missingDirective].filter(Boolean).join('\n\n')
      : null;

  return { entityBlockText, slotsHint, missingDirective, correctionMsg: null, modelContext };
}

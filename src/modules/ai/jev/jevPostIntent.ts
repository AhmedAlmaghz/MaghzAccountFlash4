/**
 * JEV posting-intent adjudicator (Phase-2).
 *
 * The deterministic detector in engine/postGate.ts is the first line and
 * stays authoritative whenever it fires: an explicit "رحّلها" never waits
 * on the network. This module is the semantic second opinion for the
 * phrasings the regex cannot safely enumerate — paraphrases of
 * «اعتمدها نهائياً» / «ثبّت القيد» / dialect wordings that a bare-stem
 * widening would wrongly turn into posting permission ("سجّل عميلاً").
 *
 * Fail-safe contract (unchanged from postGate):
 *  - regex negation vetoes absolutely (negation Noul ≥ 0.60 → draft);
 *  - JEV may only ADD permission at high confidence (choice='post',
 *    confidence ≥ 0.75, negation < 0.35);
 *  - any miss/timeout/disabled state returns the deterministic verdict.
 * One speculative request: a Choice for the intent plus a companion Noul
 * for negation (the documented companion-Noul pattern — a Choice always
 * picks something, so "no option fits" needs its own question).
 */

import { jevSystemOne } from './jevClient';
import { getJevConfig } from './jevConfig';
import { deadlineOr } from '../engine/deadline';
import { detectExplicitPostIntent } from '../engine/postGate';
import { jevUsageFromResult, recordJevMetric } from './jevMetrics';

export interface PostIntentOutcome {
  postRequested: boolean;
  source: 'deterministic' | 'jev' | 'fallback';
  jevUsed: boolean;
  confidence?: number;
  negationScore?: number;
}

export const POST_INTENT_CONFIDENCE_MIN = 0.75;
export const POST_INTENT_NEGATION_VETO = 0.6;
export const POST_INTENT_NEGATION_MAX = 0.35;

/** Choice criteria shared with the unified preamble (Phase-42). */
export const POST_INTENT_CRITERIA: Record<string, string> = {
  post: 'المستخدم يطلب صراحة تنفيذ الترحيل أو الاعتماد أو القيد المحاسبي الآن (مثل: نفّذ القيد، اعتمد المسير، رحّل الفواتير، اقفل السنة المالية)',
  draft: 'المستخدم يطلب إنشاء أو حفظ مسودة أو سند أو فاتورة دون ترحيل، أو يصف دفعاً نقدياً بلا طلب ترحيل',
  none: 'سؤال أو استعلام أو بحث أو حالة أمر تشغيل (قيد التنفيذ) أو دردشة، بلا طلب ترحيل',
};

/**
 * Pure interpretation of the two answers — exported so the thresholds are
 * pinned by tests without a live key. Returns null when the answers are
 * unusable (caller keeps the deterministic verdict).
 */
export function interpretJevPostIntent(
  answers: Record<string, unknown> | null | undefined,
): { postRequested: boolean; confidence: number; negationScore: number } | null {
  if (!answers) return null;
  const intent = answers.intent as { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> } | undefined;
  if (!intent || typeof intent !== 'object') return null;
  const choice = typeof intent.choice === 'string' ? intent.choice : '';
  const confidence = typeof intent.confidence === 'number' && Number.isFinite(intent.confidence) ? intent.confidence : 0;
  const negationRaw = (answers.negation as { noul?: unknown } | undefined)?.noul;
  const negationScore = typeof negationRaw === 'number' && Number.isFinite(negationRaw) ? negationRaw : 0;

  // Negation is an absolute veto — it outranks every other signal.
  if (negationScore >= POST_INTENT_NEGATION_VETO) {
    return { postRequested: false, confidence, negationScore };
  }
  const postRequested =
    choice === 'post' && confidence >= POST_INTENT_CONFIDENCE_MIN && negationScore < POST_INTENT_NEGATION_MAX;
  return { postRequested, confidence, negationScore };
}

export async function detectExplicitPostIntentWithJev(
  companyId: string,
  userText: string | null | undefined,
): Promise<PostIntentOutcome> {
  const deterministic = detectExplicitPostIntent(userText);
  if (deterministic) return { postRequested: true, source: 'deterministic', jevUsed: false };
  if (!userText || !userText.trim()) return { postRequested: false, source: 'fallback', jevUsed: false };

  const config = await getJevConfig(companyId).catch(() => null);
  const enabled = !!config?.enabled && !!config.apiKey && !!(config.guardEnabled || config.routerEnabled);
  if (!enabled) return { postRequested: false, source: 'fallback', jevUsed: false };

  const start = Date.now();
  const result = await deadlineOr(
    jevSystemOne(
      companyId,
      {
        state: { userText },
        questions: {
          intent: {
            type: 'choice',
            instructions: 'ما نية المستخدم الرئيسية في هذه الرسالة؟',
            criteria: POST_INTENT_CRITERIA,
          },
          negation: {
            type: 'noul',
            instructions: 'هل ينفي النص الترحيل أو يطلب مسودة فقط (بدون ترحيل، لا ترحّل، دون ترحيل، مسودة فقط)؟',
          },
        },
      },
      { timeoutMs: 1500, label: 'jev-post-intent' },
    ),
    1800,
    null,
    'jev-post-intent',
  ).catch(() => null);

  const interpreted = interpretJevPostIntent(
    result?.answers as Record<string, unknown> | undefined,
  );
  if (!result?.answers || !interpreted) {
    return { postRequested: false, source: 'fallback', jevUsed: false };
  }

  const usage = jevUsageFromResult(result, { userText });
  recordJevMetric({
    at: Date.now(), label: 'post-intent',
    latencyMs: Math.max(1, Date.now() - start),
    inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
    costUsd: usage.costUsd, confidence: interpreted.confidence, jevUsed: true,
  });

  return {
    postRequested: interpreted.postRequested,
    source: 'jev',
    jevUsed: true,
    confidence: interpreted.confidence,
    negationScore: interpreted.negationScore,
  };
}
/**
 * ai.resolve_entities — the ONLY model-facing entity-resolution tool.
 *
 * Replaces the old fan-out pattern (one LLM turn + one 200-row fetch PER
 * search.* family). The engine calls entityService directly in send(); this
 * tool exists so the model can resolve a missed/ambiguous entity mid-chain
 * with the same deterministic contract (same/confirm/missing) instead of
 * guessing across search.* tools.
 */
import type { ToolDefinition } from '../types';
import { resolveEntities, type EntityKind } from '../engine/entityService';

const KINDS: EntityKind[] = [
  'customer',
  'supplier',
  'product',
  'account',
  'cash_box',
  'warehouse',
  'employee',
  'lead',
  'opportunity',
  'invoice',
  'purchaseInvoice',
  'quotation',
  'receiptVoucher',
  'paymentVoucher',
  'workOrder',
  'bom',
  'task',
  'activity',
  'asset',
];

export const entityTools: ToolDefinition[] = [
  {
    name: 'ai.resolve_entities',
    labelAr: 'حل الكيانات',
    descriptionAr:
      'يحل أسماء الكيانات الجزئية أو الأكواد/الباركود إلى معرفاتها. استخدمه مع نص قصير (جزء مميز من الاسم) ونوع الكيان. يعيد: same (استخدم المعرف مباشرة) أو confirm (مرشحون — اسأل سؤالاً واحداً للكتابات أو اختر الأرجح للقراءات مع ذكر الافتراض) أو missing (لم تُطابق هذه الصياغة — يمكنك محاولة أخيرة أقصر/تهجئة بديلة قبل إخبار المستخدم والسؤال عن الإنشاء — لا تنشئ تلقائياً) أو skip (نص قائمة طويلة — استخدم دفعات).',
    permission: 'ai.use',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        entities: {
          type: 'array',
          maxItems: 24,
          description: 'الكيانات المطلوب حلها (نص قصير مميز + نوع) — حتى 24 كياناً في استدعاء واحد',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'النص المراد حله' },
              kind: { type: 'string', description: `النوع: ${KINDS.join('/')}` },
            },
            required: ['text', 'kind'],
          },
        },
      },
      required: ['entities'],
    },
    execute: async (args, ctx) => {
      const raw = args.entities;
      if (!Array.isArray(raw) || raw.length === 0) {
        return { error: 'entities مطلوبة (مصفوفة غير فارغة)' };
      }
      const requests = raw
        .slice(0, 24)
        .filter(
          (e): e is { text: unknown; kind: unknown } =>
            !!e && typeof e === 'object' && 'text' in (e as object) && 'kind' in (e as object),
        )
        .map((e) => ({
          text: String((e as { text: unknown }).text ?? '').trim(),
          kind: String((e as { kind: unknown }).kind ?? '').trim() as EntityKind,
        }))
        .filter((e) => e.text.length > 0 && (KINDS as string[]).includes(e.kind));
      if (requests.length === 0) {
        return { error: 'لا كيانات صالحة (text غير فارغ + kind من القائمة المدعومة)' };
      }
      const resolved = await resolveEntities(requests, ctx.companyId, { rbacFilter: true });
      return {
        resolved: resolved.map((r) => ({
          text: r.request.text,
          kind: r.request.kind,
          status: r.status,
          id: r.id,
          name: r.name,
          score: r.score,
          candidates: r.candidates,
        })),
      };
    },
  },
];

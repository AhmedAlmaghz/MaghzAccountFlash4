import type { ToolDefinition, ToolLedgerView } from '../types';
import { aiApi } from '../api/index';
import { enqueueBatch, getBatch, listBatches, clearQueue, planBatch, appendBatch, commitBatch, preflightResumeBatch } from '../api/batch';
import { planBatchResume, resolveBatchItems, summarizeBatchProgress, summarizeMission, summarizeBatchPlan, buildIdempotencyKey, batchToolLayer, type BatchItemInput } from '../engine/batchQueue';
import { isBatchActive } from '../engine/batchRunner';
import { getTool } from './registry';
import { canExecute } from '../engine/toolExecutor';
import { extractLedgerEntity, normalizeEntityName } from '../engine/taskLedger';

/**
 * Batch tools — ONE approval for MANY operations.
 *
 * `ai.enqueue_batch` lets the model group 20–100+ write calls (same type,
 * mixed, or composite with depends_on links) into a single confirmation
 * card. The renderer worker then executes them one by one with per-item
 * RBAC, retry/backoff and skip-downstream semantics; progress survives
 * restarts because all state lives in Postgres (ai_job_batches/items).
 */

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

const BATCH_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    tool: { type: 'string', description: 'اسم الأداة الكتابية (مثل sales.create_invoice)' },
    args: { type: 'object', description: 'وسائط الأداة — نفس وسائط الاستدعاء المفرد' },
    after: {
      description: 'اعتماد على عنصر سابق: رقمه التسلسلي (0-based) أو مرجعه الدلالي ref. يُترك فارغاً للمستقل',
    },
    label: { type: 'string', description: 'شارة عرض بشرية (مثل اتجاه المستند: "معكوس ← مشتريات") — تُعرض في بطاقة الموافقة، لا تُنفَّذ' },
    ref: { type: 'string', description: 'اسم دلالي لهذا العنصر لتشير إليه عناصر لاحقة عبر after' },
  },
  required: ['tool', 'args'],
};

/** هل تشير وسائط العنصر إلى مرجع عنصر مُسقَط؟ ({{ref}} / {{ref.field}} / @ref) */
function argsReferenceRef(value: unknown, ref: string): boolean {  if (typeof value === 'string') {
    return value === `@${ref}` || value.includes(`{{${ref}}}`) || value.includes(`{{${ref}.`);
  }
  if (Array.isArray(value)) return value.some((v) => argsReferenceRef(v, ref));
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((v) => argsReferenceRef(v, ref));
  }
  return false;
}

/**
 * تعقيم اسم أداة العنصر: الجلسة 2026-09-14 سجلت عنصراً باسم يحوي JSON
 * مشوهاً ("inventory.create_product},{args:{costPrice:10000,...") فمات
 * العنصر بأداة غير معروفة. اقتطاع كل ما بعد أول فاصل JSON يعيد اسم الأداة
 * الحقيقي غالباً — والعنصر يفشل لاحقاً بفحص واضح إن كانت الوسائط مفقودة
 * فعلاً بدل رسالة "أداة غير معروفة" غامضة.
 */
function sanitizeBatchToolName(raw: string): string {
  if (!raw) return raw;
  const cut = raw.split(/[{}[\]]/)[0];
  return cut.trim() || raw.trim();
}

/** الحقول المرجعية الشائعة التي يجب أن تكون UUID حقيقية (قاعدة 42). */
const ID_FIELDS = [
  'customerId', 'supplierId', 'productId', 'materialId', 'invoiceId',
  'warehouseId', 'fromWarehouseId',
  'toWarehouseId', 'cashBoxId', 'employeeId', 'accountId', 'unitId',
  'baseUnitId', 'productTypeId', 'categoryId', 'departmentId', 'leadId',
  'opportunityId', 'taskId', 'activityId', 'workOrderId', 'bomId', 'bomProductId',
  'shiftId', 'payrollRunId', 'quotationId', 'receiptVoucherId', 'paymentVoucherId',
  'returnId', 'assetId', 'periodId',
  'openingStockWarehouseId',
] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PreflightProblem {
  index: number;
  problem: string;
}

/**
 * فحص مسبق لعناصر الدفعة قبل الإرسال — الأخطاء القاتلة (حقل مرجعي ليس
 * UUID، وسائط فارغة) تكشف هنا بإفصاح لكل عنصر بدل أن تكشف بعد موافقة
 * المستخدم وقت التنفيذ (MISSING_ID بعد الموافقة = "عمليات ناقصة" وافق
 * عليها المستخدم دون علمه). المراجع {{ref}} و@ref تُتخطى — تُحل وقت التشغيل.
 */
export function preflightValidateItems(items: NormalizedBatchItem[]): PreflightProblem[] {  const problems: PreflightProblem[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it.tool) {
      problems.push({ index: i, problem: 'اسم الأداة فارغ — كل عنصر يحتاج {tool, args}' });
      continue;
    }
    // أدوات غير معروفة: الفحص المسبق يخص الأدوات المعروفة — الأداة المجهولة
    // تحافظ على مسارها الحالي (رفض "أداة غير معروفة" من enqueueBatch).
    if (!getTool(it.tool)) continue;
    const argKeys = Object.keys(it.args);
    if (argKeys.length === 0) {
      problems.push({ index: i, problem: `الوسائط args فارغة لـ ${it.tool} — أعد إرسال العنصر بصيغة صحيحة` });
      continue;
    }
    for (const field of ID_FIELDS) {
      const v = it.args[field];
      if (v === undefined || v === null) continue;
      if (typeof v !== 'string') continue;
      if (v.includes('{{') || v.startsWith('@')) continue; // مرجع يُحل وقت التشغيل
      if (!UUID_RE.test(v.trim())) {
        problems.push({
          index: i,
          problem: `الحقل ${field} في ${it.tool} ليس UUID صالحاً ("${v.slice(0, 40)}") — استخدم معرفاً من أدوات البحث (search.*) ولا تمرر أسماء أو أكواداً حرفية`,
        });
      }
    }
    // الحقول المرجعية داخل السطور (lines[]/items[]): الجلسة 2026-09-24 سجلت
    // 5 دفعات متتالية فاشلة بـ "productId مطلوب"/"materialId" لأن الفحص كان
    // يرى المستوى الأعلى فقط — والسطور كانت تحمل أسماءً حرفية لا UUID.
    const nestedLines = it.args.lines ?? it.args.items;
    if (Array.isArray(nestedLines)) {
      nestedLines.forEach((rawLine, li) => {
        if (!rawLine || typeof rawLine !== 'object') return;
        const line = rawLine as Record<string, unknown>;
        for (const field of ID_FIELDS) {
          const v = line[field];
          if (v === undefined || v === null) continue;
          if (typeof v !== 'string') continue;
          if (v.includes('{{') || v.startsWith('@')) continue;
          if (!UUID_RE.test(v.trim())) {
            problems.push({
              index: i,
              problem: `العنصر ${i + 1} سطر ${li + 1}: الحقل ${field} ليس UUID صالحاً ("${v.slice(0, 40)}") — استخدم معرفاً من أدوات البحث (search.products/units…) ولا تمرر أسماء حرفية`,
            });
          }
        }
      });
    }
  }
  return problems;
}

interface NormalizedBatchItem {
  tool: string;
  args: Record<string, unknown>;
  after?: number | string;
  ref?: string;
  label?: string;
}

/**
 * Normalize one raw model-emitted item into canonical {tool, args, after,
 * ref, label} — hoisting stray top-level params into args and tolerating
 * the {name,type,data} / {action,payload,ref} shapes seen in real sessions.
 * Exported for ai.preview_batch (dry-run validation without creation).
 */
export function normalizeBatchItems(rawItems: unknown): NormalizedBatchItem[] {
  const list = Array.isArray(rawItems) ? (rawItems as Array<Record<string, unknown>>) : [];
  // Hoist stray top-level params into args (the model sometimes emits
  // e.g. customerId as a sibling of args). Liberal at the boundary —
  // tools ignore unknown keys, but a silently DROPPED customerId would
  // create a document without its party. args wins on conflict.
  // Shape aliases: the model emits item shapes from several conventions
  // ({tool,args} canonical; {name,type,data} and {action,payload,ref}
  // seen in real sessions) — normalize (type|action→tool,
  // data|payload→args) so the batch fails only on genuinely unknown
  // tools, never on a renamed key. Stray siblings (e.g. name) still
  // hoist into args below.
  const KNOWN_ITEM_KEYS = new Set(['tool', 'args', 'after', 'ref', 'label', 'type', 'data', 'action', 'payload']);
  const normalized = list.map((it) => {
    const rawArgs = it.args ?? it.data ?? it.payload;
    const base = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
    const stray: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(it)) {
      if (!KNOWN_ITEM_KEYS.has(k) && v !== undefined) stray[k] = v;
    }
    return {
      tool: sanitizeBatchToolName(String(it.tool || it.type || it.action || '')),
      args: { ...stray, ...base },
      after: (it.after as number | string | undefined) ?? undefined,
      ref: typeof it.ref === 'string' && it.ref.trim() ? it.ref.trim() : undefined,
      label: typeof it.label === 'string' && it.label.trim() ? it.label.trim().slice(0, 200) : undefined,
    };
  });
  // الترتيب الاعتمادي التلقائي (الجلسة 2026-09-24): النموذج غالباً لا يربط
  // بـ after، فسندٌ قبل قيد رأس المال يموت "الرصيد لا يكفي". الطبقات
  // (كيانات ← مستندات ← ترحيل/سندات) تُطبق هنا فيشترك فيها الإنشاء والمعاينة.
  return applyLayerOrder(normalized).items;
}

/**
 * الترتيب الاعتمادي: فرز مستقر حسب طبقة الأداة (batchToolLayer) مع إعادة
 * ترقيم after الرقمية. المراجع الاسمية لا تُمس (تُحل لاحقاً بالاسم).
 * يُرجع عدد المواضع المتغيرة للإفصاح في ملخص الدفعة.
 */
export function applyLayerOrder(items: NormalizedBatchItem[]): { items: NormalizedBatchItem[]; moved: number } {
  if (items.length < 2) return { items, moved: 0 };
  const order = items.map((_, i) => i);
  order.sort((a, b) => batchToolLayer(items[a].tool) - batchToolLayer(items[b].tool));
  const newIndex = new Map<number, number>();
  order.forEach((oldIdx, newIdx) => newIndex.set(oldIdx, newIdx));
  const ordered = order.map((oldIdx) => items[oldIdx]);
  for (const it of ordered) {
    if (typeof it.after === 'number') {
      const mapped = newIndex.get(it.after);
      if (mapped !== undefined) it.after = mapped;
    }
  }
  let moved = 0;
  for (let ni = 0; ni < ordered.length; ni++) {
    if (order[ni] !== ni) moved++;
  }
  return { items: ordered, moved };
}

/** هل تحوي الوسائط مرجعاً يُحل وقت التشغيل ({{ref}} / {{ref.field}} / @ref)؟ */
function containsRefPlaceholder(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('{{') || value.startsWith('@');
  if (Array.isArray(value)) return value.some(containsRefPlaceholder);
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(containsRefPlaceholder);
  }
  return false;
}

/**
 * حارس التكرار الجلسي: يُسقط عناصر إعادة إنشاء كيان أُنشئ سابقاً في نفس
 * الجلسة (من سجل المهمة) أو مرتين داخل الدفعة نفسها — والتابعون لها يُسقطون
 * تتابعياً (مرجعهم لم يعد يُنشأ). يعيد العناصر الفعّالة بعد إعادة ترقيم
 * after الرقمية، مع قائمة الإفصاح.
 * الجلسة الحقيقية 2026-09-14: نسيان المهمة أدى إلى دفعة أعادت إنشاء 5 كيانات
 * (موردين وعملاء) مكررين — الأرصدة الافتتاحية تضاعفت والبحث أعاد صفين لكل كيان.
 * الجلسة 2026-09-24: نفس الفواتير أُنشئت مرتين في دفعتين مختلفتين — لذا
 * الحارس الثاني (مفتاح عدم التكرار) يشمل المستندات أيضاً لا الكيانات فقط.
 */
export function filterSessionDuplicates(
  items: NormalizedBatchItem[],
  ledger: ToolLedgerView | null,
): { effective: NormalizedBatchItem[]; skippedDuplicates: Array<{ name: string; existing: string; reason: string }> } {
  const skippedDuplicates: Array<{ name: string; existing: string; reason: string }> = [];
  if (!ledger || items.length === 0) return { effective: items, skippedDuplicates };

  const droppedIdx = new Set<number>();
  const droppedRefs = new Set<string>();
  const seenInBatch = new Map<string, string>(); // normName → أول ظهور
  const seenKeysInBatch = new Set<string>(); // مفتاح عدم التكرار داخل الدفعة نفسها

  for (let i = 0; i < items.length; i++) {
    const entity = extractLedgerEntity(items[i]);
    if (entity) {
      const norm = normalizeEntityName(entity.name);
      if (norm) {
        const sessionDup = ledger.findDuplicateName(entity.name);
        if (sessionDup) {
          droppedIdx.add(i);
          if (items[i].ref) droppedRefs.add(items[i].ref as string);
          skippedDuplicates.push({ name: entity.name, existing: sessionDup.display, reason: 'أُنشئ سابقاً في هذه الجلسة' });
          continue;
        }
        if (seenInBatch.has(norm)) {
          droppedIdx.add(i);
          if (items[i].ref) droppedRefs.add(items[i].ref as string);
          skippedDuplicates.push({ name: entity.name, existing: seenInBatch.get(norm) as string, reason: 'مكرر داخل الدفعة نفسها' });
          continue;
        }
        seenInBatch.set(norm, entity.name);
      }
    }
    // حارس المستندات عبر الدفعات: نفس الأداة بنفس الوسائط حرفياً أُنجزت
    // سابقاً في هذه الجلسة (فاتورة/سند/قيد مكرر = فساد مالي مباشر).
    // المراجع {{ref}}/@ref تُستثنى: تُحل وقت التشغيل فمفتاحها الآن يختلف
    // عن المنفَّذ فعلاً — إسقاطها هنا كان سيمنع الدفعات المركبة الصحيحة.
    if (!droppedIdx.has(i) && typeof ledger.hasCompletedKey === 'function') {
      const args = items[i].args && typeof items[i].args === 'object' ? items[i].args : {};
      if (!containsRefPlaceholder(args)) {
        let key: string | null = null;
        try {
          key = buildIdempotencyKey(items[i].tool, args as Record<string, unknown>);
        } catch {
          key = null;
        }
        if (key && ledger.hasCompletedKey(key)) {
          droppedIdx.add(i);
          if (items[i].ref) droppedRefs.add(items[i].ref as string);
          const label = items[i].label || entity?.name || items[i].tool;
          skippedDuplicates.push({ name: label, existing: label, reason: 'نُفّذ بنفس البيانات سابقاً في هذه الجلسة' });
          continue;
        }
        if (key) {
          if (seenKeysInBatch.has(key)) {
            droppedIdx.add(i);
            if (items[i].ref) droppedRefs.add(items[i].ref as string);
            const label = items[i].label || entity?.name || items[i].tool;
            skippedDuplicates.push({ name: label, existing: label, reason: 'مكرر داخل الدفعة نفسها (نفس البيانات)' });
            continue;
          }
          seenKeysInBatch.add(key);
        }
      }
    }
  }

  // تتابع الإسقاط: تابع عنصر مُسقَط (after رقمي/اسمي أو {{ref}} في الوسائط)
  // لا يمكنه التنفيذ — مرجعه لم يعد سيُنشأ.
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < items.length; i++) {
      if (droppedIdx.has(i)) continue;
      const it = items[i];
      const afterDropped =
        (typeof it.after === 'number' && droppedIdx.has(it.after)) ||
        (typeof it.after === 'string' && droppedRefs.has(it.after)) ||
        Array.from(droppedRefs).some((r) => argsReferenceRef(it.args, r));
      if (afterDropped) {
        droppedIdx.add(i);
        if (it.ref) droppedRefs.add(it.ref);
        skippedDuplicates.push({ name: it.label || it.tool, existing: it.label || it.tool, reason: 'تابع لعنصر مُسقَط (مكرر)' });
        changed = true;
      }
    }
  }

  if (droppedIdx.size === 0) return { effective: items, skippedDuplicates };

  // إعادة ترقيم after الرقمية بعد الإسقاط (التسلسل = الفهرس الفعلي الجديد).
  const remap = new Map<number, number>();
  const effective: NormalizedBatchItem[] = [];
  items.forEach((it, i) => {
    if (!droppedIdx.has(i)) {
      remap.set(i, effective.length);
      effective.push(it);
    }
  });
  for (const it of effective) {
    if (typeof it.after === 'number') {
      const mapped = remap.get(it.after);
      if (mapped === undefined) {
        // تابع لعنصر مُسقَط لم يلتقطه التتابع (سلامة قبل الدقة)
        it.after = undefined;
      } else {
        it.after = mapped;
      }
    }
  }
  return { effective, skippedDuplicates };
}

export const batchTools: ToolDefinition[] = [
  {
    name: 'ai.enqueue_batch',
    labelAr: 'إنشاء دفعة عمليات',
    descriptionAr:
      'ينشئ دفعة عمليات مجمّعة تحت موافقة واحدة بدل بطاقة تأكيد لكل عملية — استخدمه لأي طلب يحوي أكثر من عمليتين كتابيتين (إدخال فواتير/سندات/منتجات/عملاء بالجملة، أو عمليات مركبة مرتبطة) فالموافقة واحدة بزر واحد. رتّب العناصر بحيث يسبق المُعتمَد عليه: المورّد قبل فواتيره، والفاتورة قبل سندها — واربطها عبر after (رقم تسلسلي أو ref دلالي). كشبكة أمان: النظام يعيد ترتيب العناصر تلقائياً حسب الاعتمادية (كيانات ← مستندات ← ترحيل/سندات) عندما تنسى الربط — وبطاقة الموافقة تعرض الترتيب الفعلي للتنفيذ. لتمرير مخرجات عنصر لاحق (معرف المورّد المنشأ مثلاً) استخدم {{ref.id}} أو {{ref.field}} داخل النصوص، أو @ref كقيمة كاملة — تُستبدل تلقائياً من المخرجات المحفوظة، والمرجع المجهول يُفشل العنصر بخطأ واضح. كل المعرفات (عميل/مورد/منتج/خزنة) يجب أن تكون UUID من أدوات البحث — لا تمرر أبداً كلمات حرفية مثل "bank" أو أسماء. شكل كل عنصر حصراً: {"tool": "<domain.verb>", "args": {...}, "after"?: رقم/اسم, "ref"?: "اسم", "label"?: "وصف"} — مثال: {"items": [{"tool": "sales.create_invoice", "args": {"customerId": "..."}}]}. كل عنصر يُنفَّذ بنفس صلاحياته وتدقيقه كالاستدعاء المفرد. حارس التكرار: أي عنصر يعيد إنشاء كيان (مورد/عميل/منتج/مستودع/موظف…) أُنشئ سابقاً في نفس الجلسة يُسقط تلقائياً مع إفصاح في النتيجة — فلا تعِد إنشاء ما في "ما نُفّذ" بسجل المهمة؛ ابحث عنه بـsearch.* بدلاً من ذلك. حدود الإخراج: استدعاء أداة واحد لا يحمل بأمان أكثر من ~40 عنصراً (سقف إخراج النموذج قد يبتر الاستدعاء الأكبر) — للقوائم الأطول استخدم بروتوكول المسودة: ai.plan_batch بـ expectedCount يساوي عدد عناصر قائمة المستخدم، ثم ai.append_batch مرات متعددة (≤40 عنصراً في كل مرة) بنفس الدفعة، ثم ai.commit_batch مرة واحدة للاعتماد والتنفيذ. لا تُقسِّم أبداً على دفعات متعددة.',
    permission: 'ai.use',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'عنوان الدفعة (يظهر في شريط التقدم)' },
        kind: { type: 'string', description: 'نوع الدفعة: sales_invoice / purchase_invoice / mixed …' },
        items: {
          type: 'array',
          description: 'عناصر الدفعة كلها في دفعة واحدة بلا حد أقصى — لا تُقسَّم أبداً على دفعات متتابعة',
          items: BATCH_ITEM_SCHEMA,
        },
      },
      required: ['items'],
    },
    summarizeArgs: (a) => {
      const items = Array.isArray(a.items) ? a.items as Array<Record<string, unknown>> : [];
      // Same shape tolerance as execute(): the model sometimes emits
      // {name, type, data} or {action, payload} — the card must show the
      // real tool, never '?'.
      const toolOf = (i: Record<string, unknown>) => String(i.tool || i.type || i.action || '?');
      const tools = [...new Set(items.map((i) => toolOf(i)))].slice(0, 3).join('، ');
      const linked = items.filter((i) => i.after !== undefined && i.after !== null).length;
      const linkNote = linked > 0 ? ` — ${linked} مرتبطة` : '';
      const labels = items
        .map((i) => (typeof i.label === 'string' ? i.label.trim() : ''))
        .filter(Boolean)
        .slice(0, 3);
      const labelNote = labels.length > 0 ? ` — ${labels.join('؛ ')}` : '';
      const head = `دفعة ${items.length} عملية (${tools}${items.length > 0 && tools.split('، ').length >= 3 ? '…' : ''})${linkNote}${labelNote}`;
      // Full task preview — the approval card renders argsSummary verbatim
      // and ONE click here consents to every item, so hiding items behind
      // "… و N مهمة أخرى" (old preview cap: 8) made bulk prompt-injection
      // cheap: a crafted attachment could bury hundreds of financial
      // mutations behind a card that mostly said "and 492 more". Show every
      // item up to 60 with its args summary; beyond that sample + count.
      const MAX_PREVIEW = 60;
      const argBit = (it: Record<string, unknown>): string => {
        const rawArgs = it.args ?? it.data ?? it.payload;
        const inner = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
        const bits: string[] = [];
        for (const key of ['name', 'customer', 'supplier', 'product', 'invoiceNumber', 'total', 'amount', 'quantity', 'description', 'title']) {
          const v = inner[key] ?? (key === 'name' && typeof it.name === 'string' ? it.name : undefined);
          if (v !== undefined && v !== null && String(v).trim()) bits.push(`${key}: ${String(v).slice(0, 30)}`);
        }
        return bits.length > 0 ? ` {${bits.join(', ')}}` : '';
      };
      // البطاقة تعرض ترتيب التنفيذ الفعلي (طبقات الاعتمادية) لا ترتيب
      // الإرسال — وإلا وافق المستخدم على تسلسل ونُفّذ غيره.
      const order = items.map((_, i) => i)
        .sort((a, b) => batchToolLayer(toolOf(items[a])) - batchToolLayer(toolOf(items[b])));
      const newIndex = new Map<number, number>();
      order.forEach((oldIdx, newIdx) => newIndex.set(oldIdx, newIdx));
      const ordered = order.map((oldIdx) => items[oldIdx]);
      const wasReordered = order.some((oldIdx, newIdx) => oldIdx !== newIdx);
      const reorderedNote = wasReordered
        ? '\n(رُتبت تلقائياً حسب الاعتمادية: كيانات ← مستندات ← ترحيل/سندات)'
        : '';
      const shown = ordered.slice(0, MAX_PREVIEW).map((it, i) => {
        const tool = toolOf(it);
        const label = typeof it.label === 'string' && it.label.trim()
          ? ` — ${it.label.trim().slice(0, 60)}`
          : '';
        // الاعتماد الرقمي يُعرض برقمه بعد إعادة الترتيب (نفس ما سينفَّذ).
        const rawAfter = it.after as number | string | undefined;
        const shownAfter = typeof rawAfter === 'number' && wasReordered
          ? newIndex.get(rawAfter)
          : rawAfter;
        const dep = rawAfter !== undefined && rawAfter !== null
          ? ` ← بعد #${typeof shownAfter === 'number' ? shownAfter + 1 : shownAfter}`
          : '';
        return `${i + 1}. ${tool}${label}${argBit(it)}${dep}`;
      });
      const rest = items.length - shown.length;
      const tail = rest > 0 ? `\n… وعلاوة على ذلك ${rest} مهمة إضافية — اطلب القائمة الكاملة قبل الموافقة إن أردت` : '';
      const warn = items.length > 20 ? `\n⚠️ دفعة كبيرة (${items.length} عملية) برخصة واحدة — راجع كل سطر بعناية قبل الموافقة.` : '';
      return items.length > 0 ? `${head}${warn}${reorderedNote}\nالمهام:\n${shown.join('\n')}${tail}` : head;
    },
    execute: async (args, ctx) => {
      const rawItems = Array.isArray(args.items) ? args.items as Array<Record<string, unknown>> : [];
      if (rawItems.length === 0) return { error: 'items فارغة — لا توجد عناصر للدفعة' };
      const items = normalizeBatchItems(rawItems);
      // فحص مسبق (Pre-flight) قبل الإرسال: العناصر المكسورة تموت هنا بإفصاح
      // لكل عنصر بدل أن تموت بعد الموافقة وقت التنفيذ. الجلسة 2026-09-14:
      // فاتورتا مبيعات أُرسلتا بلا customerId (MISSING_ID) بعد موافقة
      // المستخدم — "عمليات ناقصة" وافق عليها المستخدم دون علمه.
      const invalidItems = preflightValidateItems(items);
      if (invalidItems.length > 0) {
        return {
          error: `فشل الفحص المسبق لـ ${invalidItems.length} عنصراً — لم تُنشأ أي دفعة. أصلح العناصر التالية وأعد الإرسال كدفعة واحدة:\n${invalidItems.slice(0, 8).map((e) => `- العنصر ${e.index + 1}: ${e.problem}`).join('\n')}`,
          invalidItems,
        };
      }
      // حارس التكرار الجلسي — قبل الإرسال: إعادة إنشاء كيان مُنشأ في نفس
      // الجلسة (نسيان المهمة) يُسقط بإفصاح صريح بدل تلويث الأرصدة والتقارير.
      const { effective, skippedDuplicates } = filterSessionDuplicates(items, ctx.ledger ?? null);
      if (effective.length === 0) {
        return {
          error: 'كل عناصر الدفعة كيانات أُنشئت سابقاً في هذه الجلسة — لم يُنشأ شيء. استخدم أدوات البحث (search.*) للوصول إليها بدل إعادة الإنشاء، وإذا أراد المستخدم كياناً جديداً بالاسم نفسه فميّزه أولاً (هاتف أو رمز).',
          skippedDuplicates,
        };
      }
      const res = await enqueueBatch({
        companyId: ctx.companyId,
        userId: ctx.userId,
        title: str(args.title) || `دفعة ${effective.length} عملية`,
        kind: str(args.kind) || 'mixed',
        items: effective,
        // Phase-23: stamp declared-total + request fingerprint so the
        // worker can prove completeness and skip exact re-entries.
        expectedCount: effective.length,
        requestHash: ctx.requestHash,
        // Phase-24: stamp the engine's posting intent (user's own words).
        postRequested: ctx.postRequested === true,
      });
      if (!res.success || !res.data) return { error: res.error || 'فشل إنشاء الدفعة' };
      // P2: disclose dedup — exact-duplicate items are dropped by the
      // idempotency key (ON CONFLICT DO NOTHING); the model must know its
      // batch shrank instead of wondering where items went.
      const deduped = res.data.deduped ?? 0;
      const dupNote = skippedDuplicates.length > 0
        ? ` — ⚠️ أُسقط ${skippedDuplicates.length} عنصراً مكرراً (${skippedDuplicates.slice(0, 5).map((d) => d.name).join('، ')}) لأنه أُنشئ سابقاً في هذه الجلسة — لا تعِد إنشاءه`
        : '';
      return {
        batchId: res.data.batchId,
        total: res.data.total,
        ...(deduped > 0 ? { deduped, dedupNote: `أُسقط ${deduped} عنصراً مكرراً تماماً (نفس الأداة والوسائط) — لن تُنفَّذ مرتين` } : {}),
        ...(skippedDuplicates.length > 0 ? { skippedDuplicates } : {}),
        summary: `أُنشئت الدفعة (${res.data.total} عملية${deduped > 0 ? ` بعد إسقاط ${deduped} مكرر` : ''})${dupNote} — ستبدأ فور موافقتك، وتستطيع متابعة التقدم لحظة بلحظة`,
        startBatchRun: res.data.batchId,
      };
    },
  },
  {
    name: 'ai.preview_batch',
    labelAr: 'معاينة دفعة (تجربة جافة)',
    descriptionAr:
      'يفحص دفعة دون تنفيذها ويعرض خطة مرقمة بما سيُنفَّذ. وضعان: (1) items مقترحة — التطبيع والفحص المسبق والصلاحيات والتكرار وسلامة الاعتمادات قبل ai.enqueue_batch (للدفعات الصغيرة/المعقدة). (2) batchId لمسودة قائمة — يعرض خطتها المُلحقة كما ستظهر في بطاقة الاعتماد (بلا إعادة إصدار للعناصر، فهو مجاني للقوائم الطويلة).',
    permission: 'ai.use',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        batchId: { type: 'string', description: 'معرف مسودة قائمة لمعاينة خطتها المُلحقة (بديل عن items)' },
        items: {
          type: 'array',
          description: 'عناصر الدفعة المقترحة بنفس صيغة ai.enqueue_batch — كلها في دفعة واحدة بلا حد أقصى',
          items: BATCH_ITEM_SCHEMA,
        },
      },
    },
    execute: async (args, ctx) => {
      // Phase-23 mode 2: preview a STAGED draft by id. No re-emission —
      // the plan renders from persisted rows (the same text the commit
      // card will show), so verifying a 500-item draft costs no output
      // tokens at all.
      const previewBatchId = str(args.batchId);
      if (previewBatchId) {
        const got = await getBatch(previewBatchId, { companyId: ctx.companyId, userId: ctx.userId });
        if (!got.success || !got.data) return { error: got.error || 'الدفعة غير موجودة' };
        const d = got.data;
        const planText = summarizeBatchPlan(d.items ?? [], d.expectedCount);
        return {
          verdict: d.status === 'draft' ? 'ready' : 'already-sealed',
          batchId: d.id,
          status: d.status,
          total: d.totalCount,
          expectedCount: d.expectedCount,
          progress: summarizeBatchProgress(d.doneCount, d.failedCount, d.skippedCount, d.totalCount),
          plan: planText,
          summary: d.status === 'draft'
            ? `المسودة فيها ${d.totalCount} عملية مُلحقة ${d.expectedCount !== null ? `(متوقع ${d.expectedCount})` : ''} — راجع الخطة ثم ai.commit_batch للاعتماد والتنفيذ`
            : `الدفعة بحالة "${d.status}" — ليست مسودة قابلة للإلحاق/الاعتماد`,
        };
      }
      // Dry run — mirrors the enqueue pipeline (normalize → preflight →
      // duplicates → DAG) plus upfront RBAC, but creates NOTHING.
      const rawItems = Array.isArray(args.items) ? args.items as Array<Record<string, unknown>> : [];
      if (rawItems.length === 0) return { error: 'items فارغة — لا توجد عناصر للمعاينة (مرّر items أو batchId لمسودة)' };
      const items = normalizeBatchItems(rawItems);
      const problems: Array<{ index: number; problem: string }> = [];

      // 1. Unknown tools + upfront RBAC (same wall the worker enforces).
      for (let i = 0; i < items.length; i++) {
        const tool = items[i].tool ? getTool(items[i].tool) : undefined;
        if (!tool) {
          problems.push({ index: i, problem: `الأداة "${items[i].tool || '؟'}" غير معروفة — راجع أسماء الأدوات` });
          continue;
        }
        if (!canExecute(tool)) {
          problems.push({ index: i, problem: `${items[i].tool} خارج صلاحياتك الحالية — اطلب صلاحية أعلى أو أسقط العنصر` });
        }
      }
      // 2. Preflight (UUIDs, empty args) — identical to enqueue's gate.
      for (const p of preflightValidateItems(items)) problems.push(p);
      // 3. Session duplicates (preview only — nothing dropped for real).
      const { effective, skippedDuplicates } = filterSessionDuplicates(items, ctx.ledger ?? null);
      if (effective.length === 0) {
        // Mirrors enqueue's honest refusal (same words): everything proposed
        // already exists this session — previewing an empty DAG would only
        // produce a confusing "empty batch" error.
        return {
          verdict: 'fix-first',
          total: items.length,
          effective: 0,
          skippedDuplicates: skippedDuplicates.map((d) => ({ name: d.name, reason: d.reason })),
          problems: [{
            index: -1,
            problem: 'كل عناصر الدفعة كيانات أُنشئت سابقاً في هذه الجلسة — لا شيء لمعاينته. استخدم أدوات البحث (search.*) للوصول إليها بدل إعادة الإنشاء.',
          }],
          plan: [],
          summary: 'لا توجد عناصر فعّالة للمعاينة — كل المقترح مكرر من هذه الجلسة',
        };
      }
      // 4. DAG proof on the effective set (dedup + forward-ref + cycle).
      const dagInputs: BatchItemInput[] = effective.map((it) => ({
        tool: it.tool,
        args: it.args,
        ...(it.after !== undefined ? { after: it.after } : {}),
        ...(it.ref ? { ref: it.ref } : {}),
        ...(it.label ? { label: it.label } : {}),
      }));
      const dag = resolveBatchItems(dagInputs);
      if (!dag.ok) {
        problems.push({ index: -1, problem: `اعتمادات الدفعة مكسورة: ${dag.error}` });
      }
      const verdict = problems.length === 0 ? 'ready' : 'fix-first';
      const plan = dag.ok
        ? dag.items.map((it) => ({
          seq: it.seq + 1,
          tool: it.tool,
          ...(it.label ? { label: it.label } : {}),
          ...(it.ref ? { ref: it.ref } : {}),
          ...(it.afterSeq !== null ? { after: it.afterSeq + 1 } : {}),
        }))
        : [];
      return {
        verdict,
        total: items.length,
        effective: effective.length,
        skippedDuplicates: skippedDuplicates.map((d) => ({ name: d.name, reason: d.reason })),
        problems: problems.slice(0, 12),
        plan,
        summary: verdict === 'ready'
          ? `الخطة سليمة: ${effective.length} عملية جاهزة للتنفيذ — اعرضها على المستخدم ثم أنشئها بـ ai.enqueue_batch`
          : `الخطة تحتاج إصلاحاً (${problems.length} مشكلة) — أصلحها وأعد المعاينة قبل الإنشاء`,
      };
    },
  },
  {
    // ── Phase-23 plan→append→commit protocol ─────────────────────────────
    // Why: one tool call physically cannot carry a long list (provider
    // output ceiling ~10k tokens truncates it, silently). Staging into a
    // DRAFT batch across many modest appends makes truncation structurally
    // impossible: every chunk lands durably before the next is emitted,
    // expectedCount proves completeness at commit, and ONE approval card
    // (commit) still covers the whole request. Draft staging executes NO
    // financial write — hence dangerLevel 'read' (allowlisted in
    // toolsContract: harness-internal staging only, no business data
    // read or written; per-item RBAC still enforced at append AND again
    // by the executor at run time).
    name: 'ai.plan_batch',
    labelAr: 'فتح مسودة دفعة',
    descriptionAr:
      'الخطوة 1 من بروتوكول القوائم الطويلة (فقط عندما تكون لديك قائمة عمليات فعلية >40 عملية كتابية من طلب المستخدم — لا تفتح مسودة فارغة أو لطلب قصير): يُنشئ مسودة دفعة فارغة (لا تُنفَّذ فيها أي عملية بعد) ويعيد batchId. مرّر expectedCount = العدد الدقيق لعناصر قائمة المستخدم الأصلية — يُقارَن عند الاعتماد بما أُلحق فعلاً فلا تختفي عناصر بصمت. ثم ألحق العناصر عبر ai.append_batch دفعات صغيرة (≤40 عنصراً في الاستدعاء)، وأنهِ بـ ai.commit_batch. استخدمه متى زاد الطلب عن ~40 عملية أو عندما كانت القائمة أطول من أن تُكتب في استدعاء أداة واحد بأمان.',
    permission: 'ai.use',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'عنوان الدفعة (يظهر في شريط التقدم وبطاقة الاعتماد)' },
        kind: { type: 'string', description: 'نوع الدفعة: sales_invoice / purchase_invoice / mixed …' },
        expectedCount: { type: 'number', description: 'عدد عناصر قائمة المستخدم الكلي كما طلبها — مرجعية الاكتمال عند الاعتماد' },
      },
    },
    execute: async (args, ctx) => {
      const rawExpected = args.expectedCount;
      const expectedCount = typeof rawExpected === 'number' && Number.isFinite(rawExpected) && rawExpected >= 0
        ? Math.floor(rawExpected)
        : undefined;
      const res = await planBatch({
        companyId: ctx.companyId,
        userId: ctx.userId,
        title: str(args.title) || 'مسودة دفعة',
        kind: str(args.kind) || 'mixed',
        expectedCount,
        requestHash: ctx.requestHash,
        postRequested: ctx.postRequested === true,
      });
      if (!res.success || !res.data) return { error: res.error || 'فشل إنشاء المسودة' };
      return {
        batchId: res.data.batchId,
        expectedCount: expectedCount ?? null,
        summary: `فُتحت مسودة الدفعة ${res.data.batchId.slice(0, 8)}…${expectedCount !== undefined ? ` بمتوقع ${expectedCount} عملية` : ''} — ألحق العناصر الآن بـ ai.append_batch (≤40 عنصراً في كل استدعاء، بالترتيب الاعتمادي) ثم اعتمد بـ ai.commit_batch. المسودة لا تُنفّذ شيئاً قبل الاعتماد.`,
      };
    },
  },
  {
    name: 'ai.append_batch',
    labelAr: 'إلحاق عناصر بمسودة دفعة',
    descriptionAr:
      'الخطوة 2: يُلحق عناصر إلى مسودة دفعة موجودة (لا يُنشئ دفعة جديدة أبداً) — شكّل كل عنصر حصراً {"tool": "...", "args": {...}, "after"?: رقم/اسم, "ref"?: "اسم", "label"?: "وصف"} بنفس صيغة ai.enqueue_batch، و≤40 عنصراً في الاستدعاء الواحد. كرّر الاستدعاء حتى يبلغ المجموع (total في النتيجة) عدد قائمة المستخدم كاملاً. الاعتماد: after برقم = تسلسل عالمي من نتائج append السابقة، وباسم ref = منتِج بالاسم (أي عنصر سابق في المسودة أو نفس هذا الاستدعاء) — لروابط داخل الاستدعاء الواحد استخدم أسماء ref دائماً. العناصر المكررة (نفس البيانات أُلحقت سابقاً) تُسقط وتُحتسب في deduped. لا يُنفَّذ شيء من المسودة حتى ai.commit_batch.',
    permission: 'ai.use',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        batchId: { type: 'string', description: 'معرف المسودة من ai.plan_batch' },
        items: {
          type: 'array',
          description: 'عناصر هذا الاستدعاء فقط (≤40) — تُلحق بالمسودة نفسها، لا تُنشئ دفعة جديدة',
          items: BATCH_ITEM_SCHEMA,
        },
      },
      required: ['batchId', 'items'],
    },
    execute: async (args, ctx) => {
      const batchId = str(args.batchId);
      if (!batchId) return { error: 'batchId مطلوب — أنشئ المسودة أولاً بـ ai.plan_batch' };
      const rawItems = Array.isArray(args.items) ? args.items as Array<Record<string, unknown>> : [];
      if (rawItems.length === 0) return { error: 'items فارغة — لا عناصر للإلحاق في هذا الاستدعاء' };
      const items = normalizeBatchItems(rawItems);
      // Same pre-flight wall as enqueue: broken items die HERE (before the
      // user ever sees an approval card for a plan that cannot run).
      const invalidItems = preflightValidateItems(items);
      if (invalidItems.length > 0) {
        return {
          error: `فشل الفحص المسبق لـ ${invalidItems.length} عنصراً — لم يُلحق شيء. أصلح وأعد هذا الاستدعاء:\n${invalidItems.slice(0, 8).map((e) => `- العنصر ${e.index + 1}: ${e.problem}`).join('\n')}`,
          invalidItems,
        };
      }
      // Session-duplicate guard (same as enqueue): re-staging an entity
      // created earlier this session is dropped with disclosure; its
      // dependents in this call cascade-drop with it.
      const { effective, skippedDuplicates } = filterSessionDuplicates(items, ctx.ledger ?? null);
      if (effective.length === 0) {
        return {
          error: 'كل عناصر هذا الاستدعاء أُنشئت سابقاً في هذه الجلسة — لم يُلحق شيء. استخدم أدوات البحث للوصول إليها بدل إعادة الإنشاء.',
          skippedDuplicates,
        };
      }
      const res = await appendBatch({
        companyId: ctx.companyId,
        userId: ctx.userId,
        batchId,
        items: effective,
        // Phase-24: validated against the draft's persisted intent
        // (stricter-wins inside appendBatch) — passed for defense in depth.
        postRequested: ctx.postRequested === true,
      });
      if (!res.success || !res.data) return { error: res.error || 'فشل إلحاق العناصر بالمسودة' };
      const d = res.data;
      return {
        batchId,
        appended: d.appended,
        deduped: d.deduped,
        total: d.total,
        firstSeq: d.firstSeq,
        ...(skippedDuplicates.length > 0 ? { skippedDuplicates } : {}),
        summary: `أُلحق ${d.appended} عنصراً (التسلسل ${d.firstSeq + 1}…${d.firstSeq + d.appended}) — مجموع المسودة الآن ${d.total} عملية${d.deduped > 0 ? `، أُسقط ${d.deduped} مكرر` : ''}. واصل الإلحاق حتى يبلغ المجموع عدد قائمة المستخدم كاملاً ثم ai.commit_batch.`,
      };
    },
  },
  {
    name: 'ai.commit_batch',
    labelAr: 'اعتماد وتنفيذ دفعة',
    descriptionAr:
      'الخطوة 3 والأخيرة: يعتمد المسودة وينفّذها كاملة تحت موافقة واحدة — بطاقة التأكيد تعرض الخطة الكاملة المُلحقة (كل العناصر بأدواتها واعتمادياتها والمتوقع مقابل المُلحق) قبل أن يضغط المستخدم موافقاً. لا تستدعِه إلا بعد أن يبلغ مجموع المسودة (نتائج ai.append_batch) عدد قائمة المستخدم كاملاً؛ إن بقي نقص فألحق البقية أولاً. التنفيذ يبدأ فور الموافقة والتقدم يظهر على البطاقة.',
    permission: 'ai.use',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        batchId: { type: 'string', description: 'معرف المسودة المكتملة من ai.plan_batch' },
      },
      required: ['batchId'],
    },
    summarizeArgs: (a) => `اعتماد وتشغيل دفعة ${String(a.batchId || '').slice(0, 8)}… — الخطة الكاملة تُحمَّل على البطاقة قبل الموافقة`,
    execute: async (args, ctx) => {
      const batchId = str(args.batchId);
      if (!batchId) return { error: 'batchId مطلوب — استخدم ai.batch_status لعرض الدفعات' };
      // Verify draft + totals BEFORE flipping: a commit against a missing
      // or already-sealed batch must fail honestly, not start nothing.
      const got = await getBatch(batchId, { companyId: ctx.companyId, userId: ctx.userId });
      if (!got.success || !got.data) return { error: got.error || 'الدفعة غير موجودة' };
      const detail = got.data;
      if (detail.status !== 'draft') {
        return {
          error: detail.status === 'pending' || detail.status === 'running'
            ? 'الدفعة مُعتمدة وتعمل/بانتظار التشغيل أصلاً — لا حاجة لاعتماد ثانٍ'
            : `لا يمكن اعتماد دفعة بحالة "${detail.status}" — الاعتماد للمسودات فقط`,
        };
      }
      if (detail.totalCount === 0) {
        return { error: 'المسودة فارغة — لم يُلحق بها أي عنصر بعد (ai.append_batch) فلا شيء لاعتماده' };
      }
      const res = await commitBatch(batchId, { companyId: ctx.companyId, userId: ctx.userId });
      if (!res.success || !res.data) return { error: res.error || 'فشل اعتماد المسودة' };
      const { total, expectedCount } = res.data;
      const shortBy = expectedCount !== null && expectedCount > total ? expectedCount - total : 0;
      return {
        batchId,
        total,
        expectedCount,
        ...(shortBy > 0 ? { shortBy } : {}),
        summary: `اعتُمدت الدفعة (${total} عملية${expectedCount !== null ? ` من متوقع ${expectedCount}` : ''})${shortBy > 0 ? ` — ⚠️ تنبيه: ${shortBy} عنصراً من قائمة المستخدم لم يُلحق قبل الاعتماد؛ أخبر المستخدم صراحة` : ''} — ستبدأ فوراً وتتابع التقدم على البطاقة`,
        startBatchRun: batchId,
      };
    },
  },
  {
    name: 'ai.resume_batch',
    labelAr: 'استئناف دفعة متوقفة',
    descriptionAr:
      'يستأنف دفعة متوقفة مؤقتاً أو متعثرة جزئياً (بعد إعادة فتح التطبيق أو إيقاف مؤقت) — يعيد العناصر الفاشلة للطابور ويكمل التنفيذ. إلزامي: استدعِ ai.batch_status أولاً وتأكد أن الدفعة ضمن resumableBatchIds (resumable=true) — لا تستدعِ الاستئناف أبداً إن كان resumableCount=0 أو الدفعة مكتملة/ملغاة/مسودة؛ الاستدعاء الخاطئ ينشئ بطاقة استئناف بلا شيء لاستئنافه.',
    permission: 'ai.use',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        batchId: { type: 'string', description: 'معرف الدفعة (من ai.batch_status)' },
      },
      required: ['batchId'],
    },
    summarizeArgs: (a) => `استئناف الدفعة ${String(a.batchId || '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const batchId = str(args.batchId);
      if (!batchId) return { error: 'batchId مطلوب — استخدم ai.batch_status لعرض الدفعات' };
      // P1 fix: a worker may already drive this batch in THIS renderer (the
      // card shows live progress). Re-approving "resume" must not report a
      // fresh resume — and must not request a second worker loop. Report
      // honestly with no startBatchRun (runBatch would short-circuit anyway,
      // but the model/user deserve the truth, not "resumed").
      if (isBatchActive(batchId)) {
        return {
          batchId,
          alreadyRunning: true,
          summary: 'الدفعة تعمل حالياً في هذه الجلسة — تقدّمها ظاهر على بطاقتها، لا حاجة لاستئناف.',
        };
      }
      const got = await aiApi.batchGet(ctx.companyId, ctx.userId, batchId);
      if (!got.success || !got.data) return { error: got.error || 'الدفعة غير موجودة' };
      const detail = got.data;
      if (detail.status === 'done') return { error: 'الدفعة مكتملة أصلاً — لا شيء لاستئنافه' };
      if (detail.status === 'cancelled') return { error: 'الدفعة ملغاة — أنشئ دفعة جديدة بدلاً من ذلك' };
      // Phase-23 parity with the engine banner path (batchResume.ts): a
      // draft was never approved, and a terminal partial has nothing left
      // to run. Without these guards the model could loop
      // approve→resume→same-partial forever (each approval reset the
      // iteration budget), re-emitting identical summaries.
      if (detail.status === 'draft') {
        return {
          batchId,
          resumed: false,
          message: `الدفعة مسودة لم تُعتمد بعد (${summarizeBatchProgress(detail.doneCount, detail.failedCount, detail.skippedCount, detail.totalCount)}) — أكمل إلحاق بقية العناصر بـ ai.append_batch ثم اعتمدها بـ ai.commit_batch.`,
        };
      }
      const pendingItems = (detail.items ?? []).filter((i) => i.status === 'queued' || i.status === 'running').length;
      // Terminal-zombie guard ONLY: nothing pending AND nothing failed —
      // re-running would re-emit the same summary forever. With failures
      // present, the permanent/transient planning below owns the answer
      // (retry the transient ones, refuse the permanent honestly).
      if (pendingItems === 0 && detail.failedCount === 0 && (detail.status === 'partial' || detail.status === 'running')) {
        return {
          batchId,
          resumed: false,
          message: `لا جديد للاستئناف — الدفعة منتهية جزئياً (${summarizeBatchProgress(detail.doneCount, detail.failedCount, detail.skippedCount, detail.totalCount)}). إن أردت إعادة الفاشلة بالذات قل ذلك صراحة، ولا تستدعِ الاستئناف مجدداً لهذه الدفعة.`,
        };
      }
      if (detail.failedCount > 0) {
        // Same honesty contract as the banner resume (chatEngine): permanent
        // failures re-fail verbatim, so report them with fixes instead of a
        // futile requeue + worker cycle the user reads as "resume is broken".
        const failed = (detail.items ?? []).filter((i) => i.status === 'failed');
        const plan = planBatchResume(failed);
        if (plan.action === 'refuse-permanent') {
          return { batchId, resumed: false, message: plan.message };
        }
        const retry = await aiApi.batchRetryFailed(ctx.companyId, ctx.userId, batchId);
        if (!retry.success) return { error: retry.error || 'فشل إعادة العناصر الفاشلة' };
      } else if (detail.status === 'paused') {
        const unpause = await aiApi.batchSetStatus(ctx.companyId, ctx.userId, batchId, 'running');
        if (!unpause.success) return { error: unpause.error || 'فشل إلغاء الإيقاف' };
      }
      return {
        batchId,
        summary: `استُؤنفت الدفعة — ${summarizeBatchProgress(detail.doneCount, 0, detail.skippedCount, detail.totalCount)}`,
        startBatchRun: batchId,
      };
    },
  },
  {
    name: 'ai.batch_status',
    labelAr: 'حالة دفعة',
    descriptionAr:
      'يعرض تقدم دفعة (مُنجز/فاشل/مُتخطّى/متبقٍ) مع أول الأخطاء إن وجدت — أو ملخص المهمة الكلي (كل الدفعات: ما أُنجز وما تبقى والمتعثر بأسمائه) عند عدم تمرير batchId. استخدمه للإجابة عن "وين وصلنا؟/ما المتبقي؟" واعرض حقل mission نصاً للمستخدم، ولاحظ أن الفاشل يعرض سببه وإجراءه المقترح.',
    permission: 'ai.use',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        batchId: { type: 'string', description: 'معرف الدفعة (اختياري — بدونه تُسرد أحدث الدفعات)' },
      },
    },
    execute: async (args, ctx) => {
      const batchId = str(args.batchId);
      if (!batchId) {
        const list = await listBatches(undefined, { companyId: ctx.companyId, userId: ctx.userId });
        if (!list.success || !list.data) return { error: list.error || 'فشل جلب الدفعات' };
        if (list.data.length === 0) {
          return {
            message: 'لا توجد دفعات بعد',
            resumableCount: 0,
            resumableBatchIds: [],
            guidance: 'لا توجد دفعات قابلة للاستئناف — لا تستدعِ ai.resume_batch ولا تنشئ قائمة استئناف.',
          };
        }
        const resumableBatchIds: string[] = [];
        for (const b of list.data) {
          if (b.status === 'done' || b.status === 'cancelled' || b.status === 'draft') continue;
          if (b.status === 'pending' && (b.totalCount ?? 0) > 0) {
            resumableBatchIds.push(b.id);
            continue;
          }
          const pre = await preflightResumeBatch(b.id, { companyId: ctx.companyId, userId: ctx.userId });
          if (pre.resumable) resumableBatchIds.push(b.id);
        }
        return {
          // ملخص المهمة أولاً: سطر واحد يجيب "ما أُنجز وما تبقى" عبر كل
          // الدفعات — النموذج يعرضه نصاً بدل تجميع البطاقات يدوياً.
          mission: summarizeMission(list.data),
          resumableCount: resumableBatchIds.length,
          resumableBatchIds,
          guidance: resumableBatchIds.length === 0
            ? 'لا توجد دفعات قابلة للاستئناف — لا تستدعِ ai.resume_batch أبداً ولا تذكر للمستخدم وجود قوائم استئناف.'
            : 'استدعِ ai.resume_batch فقط لمعرف موجود في resumableBatchIds؛ ولا تستدعِه لأي دفعة أخرى.',
          batches: list.data.map((b) => ({
            batchId: b.id,
            title: b.title,
            status: b.status,
            resumable: resumableBatchIds.includes(b.id),
            progress: summarizeBatchProgress(b.doneCount, b.failedCount, b.skippedCount, b.totalCount),
          })),
        };
      }
      const got = await getBatch(batchId, { companyId: ctx.companyId, userId: ctx.userId });
      if (!got.success || !got.data) return { error: got.error || 'الدفعة غير موجودة' };
      const d = got.data;
      // Errors as STRINGS (never objects) — the card renderer and the LLM
      // both choke on nested objects ([object Object] blindness, 2026-09-08).
      const allFailed = d.items.filter((i) => i.status === 'failed');
      const errors = allFailed
        .slice(0, 5)
        .map((i) => `#${i.seq} ${i.toolName}: ${i.lastError || '؟'}${i.errorCode ? ` (${i.errorCode})` : ''}`);
      return {
        batchId: d.id,
        title: d.title,
        status: d.status,
        progress: summarizeBatchProgress(d.doneCount, d.failedCount, d.skippedCount, d.totalCount),
        expectedCount: d.expectedCount,
        // Phase-23: never let a sliced 5 hide a 40-failure tail — the
        // count is part of the honest answer ("ما المتبقي؟").
        errorsTotal: allFailed.length,
        errors,
      };
    },
  },
  {
    name: 'ai.clear_queue',
    labelAr: 'تصفير طابور الدفعات',
    descriptionAr:
      'يلغي كل الدفعات الحية (بانتظار/تنفيذ/إيقاف مؤقت) ويركن معلقها كمُتخطّى، ويغلق الدفعات المتعثرة (partial) — تصفير كامل لأي مهام معلقة. استخدمه عندما يقول المستخدم "امسح/صفّر الطابور/الدفعات" أو عندما تتراكم دفعات ميتة تخنق الجلسة. سجلات المنفذ/الفاشل تبقى للمراجعة لكنها تخرج من الاستئناف — الاستئناف بعد التصفير يتطلب دفعة جديدة.',
    permission: 'ai.use',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {},
    },
    summarizeArgs: () => 'تصفير طابور الدفعات: إلغاء كل الحية وإغلاق المتعثرة (السجل محفوظ)',
    execute: async (args, ctx) => {
      void args;
      const res = await clearQueue({ companyId: ctx.companyId, userId: ctx.userId });
      if (!res.success || !res.data) return { error: res.error || 'فشل تصفير الطابور' };
      const { cancelled, skipped, cleared } = res.data;
      if (cancelled === 0 && cleared === 0) {
        return { cleared: true, cancelled: 0, skipped: 0, clearedPartials: 0, summary: 'الطابور فارغ أصلاً — لا دفعات حية ولا متعثرة' };
      }
      return {
        cleared: true,
        cancelled,
        skipped,
        clearedPartials: cleared,
        summary: `صُفّر الطابور: أُلغيت ${cancelled} دفعات حية ورُكن ${skipped} عنصراً معلقاً كمُتخطّى وأُغلقت ${cleared} دفعات متعثرة — السجل محفوظ للمراجعة ولا شيء قابل للاستئناف بعد الآن`,
      };
    },
  },
];

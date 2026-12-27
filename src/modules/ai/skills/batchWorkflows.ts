import type { Skill } from './types';

/**
 * Skill: Bulk & Batch Workflows (English canonical reference).
 * Complements core prompt batch rules with dependency refs, completeness
 * accounting and partial-name resolution at scale.
 */
export const batchWorkflowsSkill: Skill = {
  id: 'batch-workflows',
  nameAr: 'إدارة الدفعات والعمليات الجماعية',
  descriptionAr: 'تنفيذ القوائم الكبيرة والعمليات المتعددة بحذافير واحدة واعتماد واحد دون فقدان بنود أو تكرار إنشاء.',
  nameEn: 'Bulk & Batch Execution Workflows',
  descriptionEn: 'One-approval bulk execution with DAG dependencies, completeness checks, draft staging and honest outcome summaries.',
  loadingMode: 'trigger',
  triggers: [
    'دفعة', 'دفعات', 'بشكل جماعي', 'جماعي', 'جماعياً', 'جماعيا', 'قائمة طويلة', 'كل الموظفين',
    'batch', 'bulk', 'import list', 'all items', 'importar', 'por lotes', 'lote', 'en masse', 'lot de',
  ],
  tags: ['batch', 'workflow'],
  priority: 76,
  appliesWithTools: (tools) => tools.some((t) => t.name.startsWith('ai.') && t.name.includes('batch')),
  content: `## Bulk & Batch Execution Playbook

1. ONE approval per user request — never split into multiple batches:
   - Any user turn with more than 2 write operations belongs in ONE shared batch — splitting scatters approval clicks and loses cross-item idempotency.
   - Batch items MUST be registered WRITE tools visible to this user (RBAC); read tools never go in items. Posting items are forbidden unless the originating request explicitly asked to post (ctx.postRequested).

2. Staging by size:
   - ≤20 items (absolute max 40 in a single call): one ai.enqueue_batch call with { items: [{ tool, args, after? }], expectedCount, title }.
   - >20 items: draft protocol — ai.plan_batch → ai.append_batch in chunks of ≤40 items (pass exact expectedCount/totalCount bookkeeping per tool schema so every item lands) → ai.preview_batch (when >10 items, to validate RBAC/duplicates/DAG/references without executing) → ai.commit_batch (mints ONE human approval card for the whole staged plan).
   - Never put 50+ items into one JSON call — provider output truncation cuts off the tail; use draft appends and record offsets precisely.

3. Chaining dependencies inside ONE batch (DAG):
   - Create parent first, reference its generated ID in later items via {{ref.KEY.path}} placeholders or the after link per batch schema (backwards references only — never reference a later sequence number).
   - Example pattern: item 1 creates a new customer (key/ref alias per schema) → later invoice item for that new customer references the created customer's id placeholder instead of guessing a UUID or re-creating the customer by name.
   - Do NOT pre-resolve names of entities that the batch itself will CREATE — pre-resolution is only for EXISTING records (existing productIds, warehouseIds, accountIds, existing customerIds that aren't created inside this batch). Leaving an existing customer/product as a short partial name is also safe: the write executor resolves partial names/codes to UUIDs per item at execution — but UUIDs from ai.resolve_entities upfront are faster and deterministic.

4. Completeness & honesty:
   - Capture the user's exact requested count N (from list count or explicit statement). Pass expectedCount = N and verify batch totalCount + appended counts reach N before committing — never silently truncate a 60-item list to the first 10.
   - Track already-created entities via Task Ledger (ai tools refuse session duplicates) — if a previous turn already created half the list, skip ONLY items proven completed in the ledger and tell the user why (resumable progress, not data loss).
   - After batch finishes (batch card or ai.batch_status), summarize REAL counts: succeeded X, failed Y (with the 1–2 root error messages and affected item names), skipped/deduped Z. Never say "all done" while failed items exist in ledger/batch status.
   - On interruption or partial failure: resume via ai.resume_batch (original approval covers remaining items — do NOT enqueue a duplicate fresh batch of already-completed items).`,
};

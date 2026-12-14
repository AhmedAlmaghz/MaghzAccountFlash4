-- Phase-23: AI job-queue restructure — single-batch mandate made durable.
--
-- WHY: the queue was implemented twice (electron/aiHandler.js vs
-- browserBridge.ts) and the copies had drifted: desktop rejected batches
-- over 500 items ("enqueue in chunks") while web accepted them; the claim
-- gate honored {{ref}} dependencies on web (fragile LIKE match) but not on
-- desktop. One shared core (api/_lib/batchQueueCore.js) now owns every
-- statement; this migration adds the columns/tables that core needs:
--
-- 1. 'draft' batch status — the plan→append→commit protocol: a long list is
--    staged into ONE draft batch (ai.plan_batch + repeated ai.append_batch)
--    and executed under ONE approval at ai.commit_batch time. No reactive
--    splitting, no per-chunk approvals, no 500-item ceiling.
-- 2. expected_count — the item total the user asked for, declared at plan
--    time. Commit compares it against what was actually staged so a
--    truncated list can never be approved (or claimed done) silently.
-- 3. request_hash — stable hash of the originating user request. The worker
--    uses it (with the per-item idempotency key) to recognize an exact
--    re-entry of the SAME command in a later session and skip the already
--    executed twin instead of duplicating financial documents.
-- 4. ai_job_item_deps — materialized dependency edges (after_seq AND every
--    {{ref}}/@ref producer). The claim gate and the doomed-cascade read THIS
--    table: one SQL shape on every transport, no args-text pattern matching.
-- 5. Partial index over done items' idempotency keys for twin lookups.

ALTER TABLE ai_job_batches
  ADD COLUMN IF NOT EXISTS expected_count integer;
ALTER TABLE ai_job_batches
  ADD COLUMN IF NOT EXISTS request_hash varchar(64);
ALTER TABLE ai_job_batches
  ADD COLUMN IF NOT EXISTS sealed_at timestamp with time zone;

ALTER TABLE ai_job_batches
  DROP CONSTRAINT IF EXISTS ai_job_batches_status_check;
ALTER TABLE ai_job_batches
  ADD CONSTRAINT ai_job_batches_status_check
  CHECK (status IN ('draft', 'pending', 'running', 'paused', 'done', 'partial', 'cancelled'));

CREATE TABLE IF NOT EXISTS ai_job_item_deps (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  batch_id uuid NOT NULL REFERENCES ai_job_batches(id) ON DELETE CASCADE,
  item_seq integer NOT NULL,
  depends_on_seq integer NOT NULL,
  PRIMARY KEY (batch_id, item_seq, depends_on_seq)
);
CREATE INDEX IF NOT EXISTS idx_ai_job_item_deps_batch
  ON ai_job_item_deps (batch_id, item_seq);

-- Backfill edges from the only signal older rows carry (after_seq). Ref-only
-- edges of pre-0015 batches are unrecoverable (they were never persisted) —
-- those batches keep the legacy after_seq checks baked into the core SQL.
INSERT INTO ai_job_item_deps (company_id, batch_id, item_seq, depends_on_seq)
SELECT company_id, batch_id, seq, after_seq
  FROM ai_job_items
 WHERE after_seq IS NOT NULL
ON CONFLICT (batch_id, item_seq, depends_on_seq) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_ai_job_items_done_key
  ON ai_job_items (company_id, idempotency_key)
  WHERE status = 'done';
CREATE INDEX IF NOT EXISTS idx_ai_job_batches_request_hash
  ON ai_job_batches (company_id, user_id, request_hash)
  WHERE request_hash IS NOT NULL;

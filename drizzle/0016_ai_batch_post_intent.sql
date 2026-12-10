-- Phase-24: persisted posting intent for AI batches.
--
-- The no-posting-by-default directive (2026-12-10): posting inside a batch
-- requires the ORIGINATING user text to have explicitly asked for it.
-- The engine stamps that decision on the batch row at creation time so
-- the worker (including after restarts/resumes, possibly in another
-- session) re-derives the same gate from persisted state — never from the
-- model, never from a stale in-memory flag.
--
-- NULL = legacy batch (pre-0016): treated as NOT requested (fail-closed —
-- its posting items refuse at run time; draft items run normally).

ALTER TABLE ai_job_batches
  ADD COLUMN IF NOT EXISTS post_requested boolean;

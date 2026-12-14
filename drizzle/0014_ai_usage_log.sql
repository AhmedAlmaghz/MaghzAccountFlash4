-- Phase-3: durable AI usage/cost ledger.
-- One row per provider round-trip (reported or locally estimated tokens),
-- written fire-and-forget by the chat engine (engine/usageLog.ts).
-- Replaces the in-memory-only usageMeter/session counters: per-company
-- token spend must survive restarts and be auditable (the hourly rate
-- limiter is a cap, not a ledger).

CREATE TABLE IF NOT EXISTS ai_usage_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id uuid REFERENCES ai_chat_sessions(id) ON DELETE SET NULL,
  provider_host varchar(200),
  model varchar(120),
  prompt_tokens integer NOT NULL DEFAULT 0,
  completion_tokens integer NOT NULL DEFAULT 0,
  total_tokens integer NOT NULL DEFAULT 0,
  calls integer NOT NULL DEFAULT 1,
  failover_from varchar(200),
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_log_company_created
  ON ai_usage_log (company_id, created_at);

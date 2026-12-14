import { pgTable, uuid, varchar, integer, text, timestamp, jsonb, boolean } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { companies, users } from './core';

// ─── AI Chat Persistence (محادثات المساعد الذكي) ─────────────────────────────
// Sessions group chat messages per user per company.
// tool_call stores the full PendingToolCall payload as JSONB (nullable).
export const aiChatSessions = pgTable('ai_chat_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: varchar('title', { length: 200 }),
  messageCount: integer('message_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
});

export const aiChatMessages = pgTable('ai_chat_messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => aiChatSessions.id, { onDelete: 'cascade' }),
  role: varchar('role', { length: 20 }).notNull(),
  kind: varchar('kind', { length: 20 }).notNull(),
  content: text('content'),
  toolCall: jsonb('tool_call'),
  // Attachment metadata + extracted text only — binaries live in the
  // renderer registry (see modules/ai/attachments). Persisted so the
  // conversation stays meaningful after the binary expires.
  attachments: jsonb('attachments').notNull().default([]),
  sortOrder: integer('sort_order').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
});

// ─── AI Job Queue (طوابير عمليات الوكيل الذكي) ─────────────────────────────
// A batch groups many tool calls under ONE user approval. Items carry an
// optional afterSeq link to an earlier item of the same batch (DAG —
// validated in the engine before writing, so no FK here).
export const aiJobBatches = pgTable('ai_job_batches', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').references(() => aiChatSessions.id, { onDelete: 'set null' }),
  kind: varchar('kind', { length: 40 }).notNull().default('mixed'),
  title: varchar('title', { length: 200 }),
  totalCount: integer('total_count').notNull().default(0),
  doneCount: integer('done_count').notNull().default(0),
  failedCount: integer('failed_count').notNull().default(0),
  skippedCount: integer('skipped_count').notNull().default(0),
  // 'draft' (Phase-23): staged plan, not yet approved — see migration 0015.
  status: varchar('status', { length: 20 }).notNull().default('pending'),
  // Declared item total for the originating user request (plan-time intent);
  // commit compares it with the staged count so truncation is never silent.
  expectedCount: integer('expected_count'),
  // Hash of the originating user request text — cross-session twin guard.
  requestHash: varchar('request_hash', { length: 64 }),
  // Posting intent of the originating request (Phase-24, migration 0016):
  // true only when the user explicitly asked to post. NULL (legacy) reads
  // as false — fail-closed.
  postRequested: boolean('post_requested'),
  // Set when a draft is committed (approved) and becomes runnable.
  sealedAt: timestamp('sealed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
});

// Materialized dependency edges (Phase-23, migration 0015): one row per
// (item → producer) pair — after_seq edges AND {{ref}}/@ref producers.
// The claim gate and doomed-cascade join this table instead of matching
// args text, identically on every transport.
export const aiJobItemDeps = pgTable('ai_job_item_deps', {
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  batchId: uuid('batch_id').notNull().references(() => aiJobBatches.id, { onDelete: 'cascade' }),
  itemSeq: integer('item_seq').notNull(),
  dependsOnSeq: integer('depends_on_seq').notNull(),
});

// Phase-3: durable per-round-trip usage ledger (migration 0014). Written
// fire-and-forget by engine/usageLog.ts from recordAssistantTurn; tokens
// are provider-reported when available, locally estimated otherwise.
export const aiUsageLog = pgTable('ai_usage_log', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').references(() => aiChatSessions.id, { onDelete: 'set null' }),
  providerHost: varchar('provider_host', { length: 200 }),
  model: varchar('model', { length: 120 }),
  promptTokens: integer('prompt_tokens').notNull().default(0),
  completionTokens: integer('completion_tokens').notNull().default(0),
  totalTokens: integer('total_tokens').notNull().default(0),
  calls: integer('calls').notNull().default(1),
  failoverFrom: varchar('failover_from', { length: 200 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
});

export const aiJobItems = pgTable('ai_job_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  batchId: uuid('batch_id').notNull().references(() => aiJobBatches.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  toolName: varchar('tool_name', { length: 120 }).notNull(),
  args: jsonb('args').notNull().default({}),
  afterSeq: integer('after_seq'),
  idempotencyKey: varchar('idempotency_key', { length: 200 }).notNull(),
  label: varchar('label', { length: 200 }),
  ref: varchar('ref', { length: 100 }),
  resultData: jsonb('result_data'),
  status: varchar('status', { length: 20 }).notNull().default('queued'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  errorCode: varchar('error_code', { length: 40 }),
  resultRef: varchar('result_ref', { length: 200 }),
  // Claim lease (migration 0028): which renderer worker owns this running
  // item and when its lease expires. batchRecover only fails EXPIRED leases
  // (dead workers) — never a live worker's in-flight items.
  claimedBy: varchar('claimed_by', { length: 64 }),
  claimExpiresAt: timestamp('claim_expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
});

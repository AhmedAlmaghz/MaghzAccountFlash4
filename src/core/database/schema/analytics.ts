import { pgTable, uuid, varchar, text, timestamp, boolean, integer, jsonb, uniqueIndex, index } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { companies, users } from './core';

// ─── Saved Analytics Queries ──────────────────────────────────────────────────
// Multi-user saved explorer specs (migration 0020). `spec` is the validated
// AnalyticsQuerySpec JSONB; visibility (owner vs company-shared) is enforced
// in the API layer. The v_* views themselves stay hand-written SQL (Phase-0 §6).
export const savedAnalyticsQueries = pgTable('saved_analytics_queries', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 150 }).notNull(),
  description: text('description'),
  viewName: varchar('view_name', { length: 100 }).notNull(),
  spec: jsonb('spec').notNull(),
  isShared: boolean('is_shared').notNull().default(false),
  isFavorite: boolean('is_favorite').notNull().default(false),
  runCount: integer('run_count').notNull().default(0),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  ownerNameUnique: uniqueIndex('uq_saved_queries_owner_name').on(t.companyId, t.ownerUserId, sql`lower(${t.name})`),
  companyOwnerIdx: index('idx_saved_queries_company_owner').on(t.companyId, t.ownerUserId),
}));

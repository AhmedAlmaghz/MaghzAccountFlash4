import { pgTable, uuid, varchar, timestamp, date } from 'drizzle-orm/pg-core';
import { companies } from './core';

// ─── Tax Periods ──────────────────────────────────────────────────────────────
// Exists in the 0000 baseline (drizzle/0000_init.sql) and is read via raw SQL
// by the tax module / year-end checks, but had no Drizzle definition (Phase-0
// audit §7). This mirrors the baseline columns exactly; no new migration.
export const taxPeriods = pgTable('tax_periods', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  countryCode: varchar('country_code', { length: 2 }).notNull().default('YE'),
  periodType: varchar('period_type', { length: 20 }).notNull().default('manual'),
  startDate: date('start_date').notNull(),
  endDate: date('end_date').notNull(),
  status: varchar('status', { length: 20 }).notNull().default('open'), // open, closed, filed
  filedAt: timestamp('filed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

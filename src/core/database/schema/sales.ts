import { pgTable, uuid, varchar, text, timestamp, numeric, boolean, date, jsonb, integer } from 'drizzle-orm/pg-core';
import { companies } from './core';
import { products } from './inventory';

// ─── Customers ────────────────────────────────────────────────────────────────
export const customers = pgTable('customers', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  code: varchar('code', { length: 50 }),
  name: varchar('name', { length: 255 }).notNull(),
  phone: varchar('phone', { length: 50 }),
  email: varchar('email', { length: 255 }),
  address: text('address'),
  taxNumber: varchar('tax_number', { length: 50 }),
  creditLimit: numeric('credit_limit', { precision: 18, scale: 4 }),
  balance: numeric('balance', { precision: 18, scale: 4 }).notNull().default('0'),
  openingBalance: numeric('opening_balance', { precision: 18, scale: 4 }).notNull().default('0'),
  openingBalancePosted: boolean('opening_balance_posted').notNull().default(false),
  openingDate: date('opening_date'),
  isActive: boolean('is_active').notNull().default(true),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

// ─── Sales Invoices ───────────────────────────────────────────────────────────
export const salesInvoices = pgTable('sales_invoices', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  invoiceNumber: varchar('invoice_number', { length: 50 }).notNull(),
  /** Optional paper-document number entered by the user. */
  reference: varchar('reference', { length: 100 }),
  customerId: uuid('customer_id').notNull(),
  date: date('date').notNull(),
  dueDate: date('due_date'),
  subtotal: numeric('subtotal', { precision: 18, scale: 4 }).notNull().default('0'),
  discountAmount: numeric('discount_amount', { precision: 18, scale: 4 }).default('0'),
  vatAmount: numeric('vat_amount', { precision: 18, scale: 4 }).default('0'),
  totalAmount: numeric('total_amount', { precision: 18, scale: 4 }).notNull().default('0'),
  paidAmount: numeric('paid_amount', { precision: 18, scale: 4 }).default('0'),
  currencyCode: varchar('currency_code', { length: 3 }).notNull().default('YER'),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }).notNull().default('1'),
  baseCurrencyAmount: numeric('base_currency_amount', { precision: 18, scale: 4 }).notNull().default('0'),
  baseCurrencyPaid: numeric('base_currency_paid', { precision: 18, scale: 4 }).notNull().default('0'),
  // Phase 2 (IAS 21): rate at which the outstanding was LAST revalued.
  // Revaluation books only the incremental move vs this rate (then stamps
  // it), so repeated runs never double-book. NULL = never revalued.
  lastRevalRate: numeric('last_reval_rate', { precision: 18, scale: 6 }),
  status: varchar('status', { length: 20 }).default('draft'),
  paymentType: varchar('payment_type', { length: 10 }).notNull().default('credit'),
  cashBoxId: uuid('cash_box_id'),
  // POS receipt marker (separates POS sales in every list/report) + the
  // cashier shift that produced it (SET NULL keeps history if shift removed).
  isPos: boolean('is_pos').notNull().default(false),
  shiftId: uuid('shift_id'),
  notes: text('notes'),
  attachments: jsonb('attachments').default([]).notNull(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  // Soft delete (0018): deleted_at IS NULL is the default visibility filter.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  deletedBy: uuid('deleted_by'),
  deletedReason: text('deleted_reason'),
  // Multi-user optimistic concurrency: expectedVersion on update (409 on mismatch).
  docVersion: integer('doc_version').notNull().default(1),
  // P0-9 idempotency: AI tools forward ctx.idempotencyKey here; INSERT uses
  // ON CONFLICT (idempotency_key) DO NOTHING so retries never duplicate.
  idempotencyKey: varchar('idempotency_key', { length: 200 }),
});

// ─── Sales Invoice Lines ──────────────────────────────────────────────────────
export const salesInvoiceLines = pgTable('sales_invoice_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  invoiceId: uuid('invoice_id').notNull().references(() => salesInvoices.id, { onDelete: 'cascade' }),
  productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  quantity: numeric('quantity', { precision: 18, scale: 4 }).notNull(),
  // Multi-unit snapshot: chosen unit + frozen factor + qty in base unit.
  // Stock postings consume baseQuantity only (COALESCE fallback = quantity).
  unitId: uuid('unit_id'),
  unitFactor: numeric('unit_factor', { precision: 18, scale: 6 }).notNull().default('1'),
  baseQuantity: numeric('base_quantity', { precision: 18, scale: 4 }).notNull().default('0'),
  unitPrice: numeric('unit_price', { precision: 18, scale: 4 }).notNull(),
  lineTotal: numeric('line_total', { precision: 18, scale: 4 }).notNull(),
  // Cost snapshot (base-unit cost at sale time) for perpetual COGS posting.
  // Frozen at creation — products.cost_price moves later (purchases,
  // manufacturing receipts) and must not rewrite history. NOT NULL DEFAULT 0
  // with 0 meaning "unset" (method fallback) — matches migration 0030.
  unitCost: numeric('unit_cost', { precision: 18, scale: 4 }).notNull().default('0'),
  currencyCode: varchar('currency_code', { length: 3 }).notNull().default('YER'),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }).notNull().default('1'),
  baseCurrencyLineTotal: numeric('base_currency_line_total', { precision: 18, scale: 4 }).notNull().default('0'),
  docVersion: integer('doc_version').notNull().default(1),
});

// ─── Quotations ───────────────────────────────────────────────────────────────
export const quotations = pgTable('quotations', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  quotationNumber: varchar('quotation_number', { length: 50 }).notNull(),
  reference: varchar('reference', { length: 100 }),
  customerId: uuid('customer_id').notNull(),
  date: date('date').notNull(),
  expiryDate: date('expiry_date'),
  totalAmount: numeric('total_amount', { precision: 18, scale: 4 }).notNull().default('0'),
  status: varchar('status', { length: 20 }).default('draft'),
  paymentType: varchar('payment_type', { length: 10 }).notNull().default('credit'),
  cashBoxId: uuid('cash_box_id'),
  notes: text('notes'),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  docVersion: integer('doc_version').notNull().default(1),
});

// ─── Quotation Lines ──────────────────────────────────────────────────────────
export const quotationLines = pgTable('quotation_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  quotationId: uuid('quotation_id').notNull().references(() => quotations.id, { onDelete: 'cascade' }),
  productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'restrict' }),
  quantity: numeric('quantity', { precision: 18, scale: 4 }).notNull(),
  unitId: uuid('unit_id'),
  unitFactor: numeric('unit_factor', { precision: 18, scale: 6 }).notNull().default('1'),
  baseQuantity: numeric('base_quantity', { precision: 18, scale: 4 }).notNull().default('0'),
  unitPrice: numeric('unit_price', { precision: 18, scale: 4 }).notNull(),
  discountPercent: numeric('discount_percent', { precision: 5, scale: 2 }).default('0'),
  lineTotal: numeric('line_total', { precision: 18, scale: 4 }).notNull(),
  docVersion: integer('doc_version').notNull().default(1),
});

// ─── Sales Returns ────────────────────────────────────────────────────────────
export const salesReturns = pgTable('sales_returns', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  returnNumber: varchar('return_number', { length: 50 }).notNull(),
  reference: varchar('reference', { length: 100 }),
  invoiceId: uuid('invoice_id'),
  customerId: uuid('customer_id').notNull(),
  date: date('date').notNull(),
  subtotal: numeric('subtotal', { precision: 18, scale: 4 }).notNull().default('0'),
  vatAmount: numeric('vat_amount', { precision: 18, scale: 4 }).default('0'),
  totalAmount: numeric('total_amount', { precision: 18, scale: 4 }).notNull().default('0'),
  /** IAS 21: return currency + FX + total in base currency. */
  currencyCode: varchar('currency_code', { length: 3 }).notNull().default('YER'),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }).notNull().default('1'),
  baseCurrencyAmount: numeric('base_currency_amount', { precision: 18, scale: 4 }).notNull().default('0'),
  reason: text('reason'),
  status: varchar('status', { length: 20 }).default('draft'),
  paymentType: varchar('payment_type', { length: 10 }).notNull().default('credit'),
  cashBoxId: uuid('cash_box_id'),
  notes: text('notes'),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  // Soft delete (0018) — see sales_invoices above.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  deletedBy: uuid('deleted_by'),
  deletedReason: text('deleted_reason'),
  docVersion: integer('doc_version').notNull().default(1),
});

// ─── Sales Return Lines ───────────────────────────────────────────────────────
export const salesReturnLines = pgTable('sales_return_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  returnId: uuid('return_id').notNull().references(() => salesReturns.id, { onDelete: 'cascade' }),
  productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'restrict' }),
  quantity: numeric('quantity', { precision: 18, scale: 4 }).notNull(),
  unitId: uuid('unit_id'),
  unitFactor: numeric('unit_factor', { precision: 18, scale: 6 }).notNull().default('1'),
  baseQuantity: numeric('base_quantity', { precision: 18, scale: 4 }).notNull().default('0'),
  unitPrice: numeric('unit_price', { precision: 18, scale: 4 }).notNull(),
  lineTotal: numeric('line_total', { precision: 18, scale: 4 }).notNull(),
  docVersion: integer('doc_version').notNull().default(1),
});

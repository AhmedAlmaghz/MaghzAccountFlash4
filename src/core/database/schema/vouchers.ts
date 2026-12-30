import { pgTable, uuid, varchar, text, timestamp, numeric, date } from 'drizzle-orm/pg-core';
import { companies } from './core';

// ─── Receipt Vouchers (قبض) ───────────────────────────────────────────────────
export const receiptVouchers = pgTable('receipt_vouchers', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  voucherNumber: varchar('voucher_number', { length: 50 }).notNull(),
  /** Optional paper-voucher number entered by the user. */
  reference: varchar('reference', { length: 100 }),
  date: date('date').notNull(),
  customerId: uuid('customer_id'),
  // Party dimension (0022): unified counterparty (customer normally).
  partyType: varchar('party_type', { length: 20 }),
  partyId: uuid('party_id'),
  invoiceId: uuid('invoice_id'),
  amount: numeric('amount', { precision: 18, scale: 4 }).notNull(),
  amountApplied: numeric('amount_applied', { precision: 18, scale: 4 }).notNull().default('0'),
  currencyCode: varchar('currency_code', { length: 3 }).notNull().default('YER'),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }).notNull().default('1'),
  baseCurrencyAmount: numeric('base_currency_amount', { precision: 18, scale: 4 }).notNull().default('0'),
  baseCurrencyApplied: numeric('base_currency_applied', { precision: 18, scale: 4 }).notNull().default('0'),
  paymentMethod: varchar('payment_method', { length: 20 }).notNull().default('cash'),
  cashBoxId: uuid('cash_box_id'),
  checkNumber: varchar('check_number', { length: 50 }),
  checkDate: date('check_date'),
  notes: text('notes'),
  status: varchar('status', { length: 20 }).default('draft'),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  // Soft delete (0018) — see transactions above.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  deletedBy: uuid('deleted_by'),
  deletedReason: text('deleted_reason'),
  // P0-9 idempotency key.
  idempotencyKey: varchar('idempotency_key', { length: 200 }),
});

// ─── Payment Vouchers (صرف) ───────────────────────────────────────────────────
export const paymentVouchers = pgTable('payment_vouchers', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  voucherNumber: varchar('voucher_number', { length: 50 }).notNull(),
  /** Optional paper-voucher number entered by the user. */
  reference: varchar('reference', { length: 100 }),
  date: date('date').notNull(),
  supplierId: uuid('supplier_id'),
  // Party dimension (0022): who is paid — supplier, employee or customer.
  partyType: varchar('party_type', { length: 20 }),
  partyId: uuid('party_id'),
  invoiceId: uuid('invoice_id'),
  expenseAccountId: uuid('expense_account_id'),
  amount: numeric('amount', { precision: 18, scale: 4 }).notNull(),
  amountApplied: numeric('amount_applied', { precision: 18, scale: 4 }).notNull().default('0'),
  currencyCode: varchar('currency_code', { length: 3 }).notNull().default('YER'),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }).notNull().default('1'),
  baseCurrencyAmount: numeric('base_currency_amount', { precision: 18, scale: 4 }).notNull().default('0'),
  baseCurrencyApplied: numeric('base_currency_applied', { precision: 18, scale: 4 }).notNull().default('0'),
  paymentMethod: varchar('payment_method', { length: 20 }).notNull().default('cash'),
  cashBoxId: uuid('cash_box_id'),
  checkNumber: varchar('check_number', { length: 50 }),
  checkDate: date('check_date'),
  notes: text('notes'),
  status: varchar('status', { length: 20 }).default('draft'),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  // Soft delete (0018) — see receipt_vouchers above.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  deletedBy: uuid('deleted_by'),
  deletedReason: text('deleted_reason'),
  // P0-9 idempotency key.
  idempotencyKey: varchar('idempotency_key', { length: 200 }),
});

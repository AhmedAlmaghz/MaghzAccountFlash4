export interface Account {
  id: string;
  companyId: string;
  code: string;
  nameAr: string;
  nameEn?: string;
  parentId?: string;
  type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  nature: 'debit' | 'credit';
  isGroup: boolean;
  balance: number;
  /** Opening balance amount - posted through Opening Balance Equity (31201). */
  openingAmount?: number;
  openingDirection?: 'debit' | 'credit';
  openingBalancePosted?: boolean;
  /** YYYY-MM-DD — when the opening balance was posted (defaults to the entry date). */
  openingDate?: string;
  isActive: boolean;
  children?: Account[];
  createdBy?: string;
  updatedBy?: string;
}

export interface Transaction {
  id: string;
  companyId: string;
  date: string;
  reference?: string;
  description?: string;
  totalAmount: number;
  status: 'draft' | 'posted' | 'cancelled';
  entries: JournalEntry[];
  createdAt?: string;
  createdBy?: string;
  updatedBy?: string;
  /** Soft delete (0018) — set when the entry is deleted with a reason. */
  deletedAt?: string | null;
  deletedBy?: string | null;
  deletedReason?: string | null;
}

export interface JournalEntry {
  id: string;
  transactionId: string;
  accountId: string;
  account?: Account;
  debit: number;
  credit: number;
  memo?: string;
  /** Party dimension (0022): counterparty subledger key for this line. */
  partyType?: 'customer' | 'supplier' | 'employee' | string | null;
  partyId?: string | null;
  partyName?: string | null;
}

export interface TrialBalanceRow {
  accountId: string;
  accountCode: string;
  accountName: string;
  debit: number;
  credit: number;
  balance: number;
}

export interface FinancialReport {
  type: 'balance_sheet' | 'profit_loss' | 'cash_flow';
  asOfDate: string;
  lines: FinancialReportLine[];
}

export interface FinancialReportLine {
  accountId: string;
  accountCode: string;
  accountName: string;
  amount: number;
  isGroup: boolean;
  level: number;
}

export interface LedgerRow {
  id: string;
  date: string;
  reference?: string;
  description?: string;
  debit: number;
  credit: number;
  balance: number;
}

export interface ReceiptVoucher {
  id: string;
  companyId: string;
  voucherNumber: string;
  /** Optional paper-voucher reference number. */
  reference?: string;
  date: string;
  customerId: string;
  customerName: string;
  /** Party dimension (0022) — customer normally. */
  partyType?: string;
  partyId?: string;
  invoiceId?: string;
  /** P0-9 idempotency key. */
  idempotencyKey?: string;
  amount: number;
  amountApplied: number;
  currencyCode?: string;
  exchangeRate?: number;
  baseCurrencyAmount?: number;
  baseCurrencyApplied?: number;
  paymentMethod: 'cash' | 'bank' | 'check';
  cashBoxId?: string;
  checkNumber?: string;
  checkDate?: string;
  notes?: string;
  // Phase 5: 'reversed' is terminal (mirror JE netted every effect).
  status: 'draft' | 'posted' | 'cancelled' | 'reversed';
  createdAt?: string;
  createdBy?: string;
  updatedBy?: string;
  /** Soft delete (0018) — set when the voucher is deleted with a reason. */
  deletedAt?: string | null;
  deletedBy?: string | null;
  deletedReason?: string | null;
}

/** IAS 7 indirect cash-flow statement (Phase 5: JE-derived, base currency). */
export interface CashFlowLine {
  key: string;
  amount: number;
}

export interface CashFlowStatement {
  from: string;
  to: string;
  operating: CashFlowLine[];
  operatingTotal: number;
  investing: CashFlowLine[];
  investingTotal: number;
  financing: CashFlowLine[];
  financingTotal: number;
  netChange: number;
  cashBegin: number;
  cashEnd: number;
  cashChange: number;
  /** netChange − cashChange: nonzero means cash moved outside the GL. */
  unexplained: number;
}

export interface PaymentVoucher {
  id: string;
  companyId: string;
  voucherNumber: string;
  /** Optional paper-voucher reference number. */
  reference?: string;
  date: string;
  supplierId?: string;
  supplierName?: string;
  /** Party dimension (0022): who is paid — supplier, employee or customer. */
  partyType?: string;
  partyId?: string;
  invoiceId?: string;
  /** P0-9 idempotency key. */
  idempotencyKey?: string;
  expenseAccountId?: string;
  amount: number;
  amountApplied: number;
  currencyCode?: string;
  exchangeRate?: number;
  baseCurrencyAmount?: number;
  baseCurrencyApplied?: number;
  paymentMethod: 'cash' | 'bank' | 'check';
  cashBoxId?: string;
  checkNumber?: string;
  checkDate?: string;
  notes?: string;
  // Phase 5: 'reversed' is terminal (mirror JE netted every effect).
  status: 'draft' | 'posted' | 'cancelled' | 'reversed';
  createdAt?: string;
  createdBy?: string;
  updatedBy?: string;
  /** Soft delete (0018) — set when the voucher is deleted with a reason. */
  deletedAt?: string | null;
  deletedBy?: string | null;
  deletedReason?: string | null;
}
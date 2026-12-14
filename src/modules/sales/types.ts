export interface Customer {
  id: string;
  companyId: string;
  code?: string;
  name: string;
  phone?: string;
  email?: string;
  address?: string;
  taxNumber?: string;
  creditLimit?: number;
  balance: number;
  /** Opening receivable balance (customer owes us) - posted via Opening Balance Equity. */
  openingBalance?: number;
  openingBalancePosted?: boolean;
  /** YYYY-MM-DD — when the opening balance was posted (orders the statement/aging). */
  openingDate?: string;
  isActive: boolean;
  createdBy?: string;
  updatedBy?: string;
}

export interface InvoiceAttachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
  dataUrl: string;
}
export interface CustomerStatementRow {
  date: string;
  documentType: string;
  documentNumber: string;
  debit: number;
  credit: number;
  balance: number;
  notes?: string;
}

export interface SalesInvoice {
  id: string;
  companyId: string;
  invoiceNumber: string;
  /** Optional paper-document reference number. */
  reference?: string;
  customerId: string;
  customer?: Customer;
  date: string;
  dueDate?: string;
  subtotal: number;
  discountAmount: number;
  vatAmount: number;
  totalAmount: number;
  paidAmount: number;
  currencyCode?: string;
  exchangeRate?: number;
  baseCurrencyAmount?: number;
  baseCurrencyPaid?: number;
  paymentType?: string;
  cashBoxId?: string;
  docVersion?: number;
  /** P0-9 idempotency key — forwarded by AI write tools; INSERT uses ON CONFLICT. */
  idempotencyKey?: string;
  status: 'draft' | 'posted' | 'paid' | 'partially_paid' | 'cancelled';
  notes?: string;
  attachments?: InvoiceAttachment[];
  lines: SalesInvoiceLine[];
  createdBy?: string;
  updatedBy?: string;
  /** Soft delete (0018) — set when the invoice is deleted with a reason. */
  deletedAt?: string | null;
  deletedBy?: string | null;
  deletedReason?: string | null;
}

export interface SalesInvoiceLine {
  id?: string;
  invoiceId?: string;
  productId: string;
  productName?: string;
  productCode?: string;
  barcode?: string;
  sku?: string;
  unit?: string;
  /** Chosen product_units row id (snapshot — survives later unit edits). */
  unitId?: string;
  /** Frozen conversion factor at document time (base units per 1 of unit). */
  unitFactor?: number;
  /** Quantity in the base unit — the ONLY value stock postings consume. */
  baseQuantity?: number;
  /** Resolved chosen-unit display name (from product_units cache). */
  unitName?: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  /** Per-line discount % (DB column; read back by reversal + editor pages). */
  discountPercent?: number;
  /** Per-line VAT % (DB column; read back by reversal + editor pages). */
  vatPercent?: number;
  /** Frozen base-unit cost at sale time (server snapshot for perpetual COGS). */
  unitCost?: number;
  currencyCode?: string;
  exchangeRate?: number;
  baseCurrencyLineTotal?: number;
}

export interface Quotation {
  id: string;
  companyId: string;
  quotationNumber: string;
  reference?: string;
  docVersion?: number;
  customerId: string;
  customer?: Customer;
  date: string;
  expiryDate?: string;
  totalAmount: number;
  paymentType?: string;
  cashBoxId?: string;
  status: 'draft' | 'sent' | 'accepted' | 'rejected' | 'converted';
  notes?: string;
  lines: QuotationLine[];
  createdBy?: string;
  updatedBy?: string;
}

export interface QuotationLine {
  id?: string;
  quotationId?: string;
  productId: string;
  productName?: string;
  productCode?: string;
  barcode?: string;
  sku?: string;
  unit?: string;
  unitId?: string;
  unitFactor?: number;
  baseQuantity?: number;
  unitName?: string;
  quantity: number;
  unitPrice: number;
  discountPercent: number;
  lineTotal: number;
}

export interface SalesReturn {
  id: string;
  companyId: string;
  returnNumber: string;
  reference?: string;
  docVersion?: number;
  // Phase 0 fix: the DB column is nullable (standalone returns without a
  // source invoice are legal) — the type must admit undefined instead of
  // forcing mappers into String(null) === "null".
  invoiceId?: string;
  invoice?: SalesInvoice;
  customerId: string;
  customer?: Customer;
  date: string;
  subtotal: number;
  vatAmount: number;
  totalAmount: number;
  /** IAS 21: return currency + FX + total in base currency. */
  currencyCode?: string;
  exchangeRate?: number;
  baseCurrencyAmount?: number;
  reason: string;
  paymentType?: string;
  cashBoxId?: string;
  status: 'draft' | 'posted' | 'cancelled';
  notes?: string;
  lines: SalesReturnLine[];
  createdBy?: string;
  updatedBy?: string;
  /** Soft delete (0018) — set when the return is deleted with a reason. */
  deletedAt?: string | null;
  deletedBy?: string | null;
  deletedReason?: string | null;
}

export interface SalesReturnLine {
  id?: string;
  returnId?: string;
  productId: string;
  productName?: string;
  productCode?: string;
  barcode?: string;
  sku?: string;
  unit?: string;
  unitId?: string;
  unitFactor?: number;
  baseQuantity?: number;
  unitName?: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface ArAgingBucket {
  period: string;
  amount: number;
  count: number;
}

export interface CustomerArAging {
  customerId: string;
  customerName: string;
  totalDue: number;
  buckets: ArAgingBucket[];
}

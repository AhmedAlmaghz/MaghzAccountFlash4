export interface Supplier {
id: string;
companyId: string;
code?: string;
name: string;
phone?: string;
email?: string;
address?: string;
taxNumber?: string;
balance: number;
  /** Opening payable balance (we owe supplier) - posted via Opening Balance Equity. */
  openingBalance?: number;
  openingBalancePosted?: boolean;
  /** YYYY-MM-DD — when the opening balance was posted (orders the statement/aging). */
  openingDate?: string;
  isActive: boolean;
createdAt?: string;
updatedAt?: string;
createdBy?: string;
updatedBy?: string;
}

export interface PurchaseInvoice {
  id: string;
  companyId: string;
  invoiceNumber: string;
  /** Optional paper-document reference number. */
  reference?: string;
  /** Phase-1 idempotency key (0013) — AI write retries never duplicate. */
  idempotencyKey?: string | null;
  supplierId: string;
  supplier?: Supplier;
  purchaseOrderId?: string;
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
  status: 'draft' | 'posted' | 'paid' | 'partially_paid' | 'cancelled';
  notes?: string;
  createdAt?: string;
  updatedAt?: string;
  createdBy?: string;
  updatedBy?: string;
  /** 0004 optimistic-concurrency version (multi-user editors pass it as expectedVersion). */
  docVersion?: number;
  /** Soft delete (0018) — set when the invoice is deleted with a reason. */
  deletedAt?: string | null;
  deletedBy?: string | null;
  deletedReason?: string | null;
  lines: PurchaseInvoiceLine[];
}

export interface PurchaseInvoiceLine {
  id?: string;
  invoiceId?: string;
  productId?: string;
  productName?: string;
  productCode?: string;
  barcode?: string;
  sku?: string;
  unit?: string;
  unitId?: string;
  unitFactor?: number;
  baseQuantity?: number;
  unitName?: string;
  description?: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  /** Per-line discount % (DB column; read back by editor pages). */
  discountPercent?: number;
  /** Per-line VAT % (DB column; read back by editor pages). */
  vatPercent?: number;
  currencyCode?: string;
  exchangeRate?: number;
  baseCurrencyLineTotal?: number;
}

export interface PurchaseOrder {
id: string;
companyId: string;
orderNumber: string;
reference?: string;
supplierId: string;
supplier?: Supplier;
date: string;
expectedDate?: string;
totalAmount: number;
paymentType?: string;
cashBoxId?: string;
status: 'draft' | 'sent' | 'partially_received' | 'received' | 'invoiced' | 'cancelled';
notes?: string;
createdAt?: string;
updatedAt?: string;
createdBy?: string;
updatedBy?: string;
/** 0004 optimistic-concurrency version (multi-user editors pass it as expectedVersion). */
docVersion?: number;
lines?: PurchaseOrderLine[];
}

export interface PurchaseOrderLine {
id?: string;
orderId?: string;
productId?: string;
productName?: string;
productCode?: string;
barcode?: string;
sku?: string;
unit?: string;
unitId?: string;
unitFactor?: number;
baseQuantity?: number;
unitName?: string;
description?: string;
quantity: number;
unitPrice: number;
lineTotal: number;
receivedQuantity?: number;
}

export interface PurchaseReturn {
id: string;
companyId: string;
returnNumber: string;
reference?: string;
invoiceId?: string;
invoiceNumber?: string;
supplierId: string;
supplier?: Supplier;
date: string;
subtotal: number;
vatAmount: number;
totalAmount: number;
/** IAS 21: return currency + FX + total in base currency. */
currencyCode?: string;
exchangeRate?: number;
baseCurrencyAmount?: number;
paymentType?: string;
cashBoxId?: string;
status: 'draft' | 'posted' | 'cancelled';
notes?: string;
reason?: string;
createdAt?: string;
updatedAt?: string;
createdBy?: string;
updatedBy?: string;
/** 0004 optimistic-concurrency version (multi-user editors pass it as expectedVersion). */
docVersion?: number;
/** Soft delete (0018) — set when the return is deleted with a reason. */
deletedAt?: string | null;
deletedBy?: string | null;
deletedReason?: string | null;
lines: PurchaseReturnLine[];
}

export interface PurchaseReturnLine {
id?: string;
returnId?: string;
productId?: string;
productName?: string;
productCode?: string;
barcode?: string;
sku?: string;
unit?: string;
unitId?: string;
unitFactor?: number;
baseQuantity?: number;
unitName?: string;
description?: string;
quantity: number;
unitPrice: number;
lineTotal: number;
}

export interface SupplierStatementItem {
id: string;
date: string;
type: 'invoice' | 'payment' | 'return' | 'opening' | 'journal';
documentNumber: string;
description: string;
debit: number;
credit: number;
balance: number;
}

export interface ApAgingBucket {
bucket: string;
amount: number;
count: number;
}

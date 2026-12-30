import { z } from 'zod';

export const uuidSchema = z.string().uuid();
export const companyIdSchema = z.string().uuid().min(1);
export const userIdSchema = z.string().uuid().min(1);

export const paginationSchema = z.object({
  page: z.number().int().positive().default(1),
  limit: z.number().int().positive().max(100).default(50),
});

export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format (YYYY-MM-DD)');

export const currencyAmountSchema = z.number().min(0).multipleOf(0.0001);

export const percentageSchema = z.number().min(0).max(100).multipleOf(0.01);

export const nonEmptyString = z.string().min(1).max(255);

export const emailSchema = z.string().email().optional().or(z.literal('')).or(z.null());

export const phoneSchema = z.string().max(50).optional().or(z.literal('')).or(z.null());

export const usernameSchema = z.string().min(3).max(100).regex(/^[\p{L}\p{N}_.-]+$/u, 'Username must be 3-100 chars: letters, numbers, _, ., -');

export const passwordSchema = z.string().min(12, 'Password must be at least 12 characters').regex(/[A-Za-z\u0600-\u06FF]/, 'Password must contain a letter').regex(/\d/, 'Password must contain a number');

export const userRoleSchema = z.enum(['super_admin', 'admin', 'manager', 'accountant', 'sales_rep', 'viewer']);

export const createUserSchema = z.object({
  companyId: companyIdSchema,
  username: usernameSchema,
  email: emailSchema,
  fullName: z.string().max(255).optional().or(z.literal('')),
  phone: phoneSchema,
  password: passwordSchema,
  role: userRoleSchema.default('viewer'),
  branchId: uuidSchema.optional().nullable().or(z.literal('')),
  isActive: z.boolean().default(true),
});

export const updateUserSchema = z.object({
  username: usernameSchema.optional(),
  email: emailSchema,
  fullName: z.string().max(255).optional().or(z.literal('')),
  phone: phoneSchema,
  role: userRoleSchema.optional(),
  branchId: uuidSchema.optional().nullable().or(z.literal('')),
  isActive: z.boolean().optional(),
  photoUrl: z.string().max(3000000).optional().nullable(),
});

export const createRoleSchema = z.object({
  companyId: companyIdSchema,
  name: z.string().min(1).max(100).transform(s => s.trim()).refine(s => s.length > 0, 'Role name required'),
  description: z.string().max(255).optional().or(z.literal('')),
  permissions: z.array(z.string()).min(1, 'At least one permission required'),
  isSystem: z.boolean().optional().default(false),
});

export const updateRoleSchema = z.object({
  name: z.string().min(1).max(100).transform(s => s.trim()).optional(),
  description: z.string().max(255).optional().or(z.literal('')),
  permissions: z.array(z.string()).optional(),
});

export function validateInput<T>(schema: z.ZodSchema<T>, data: unknown): { success: true; data: T } | { success: false; error: string } {
  const result = schema.safeParse(data);
  if (result.success) return { success: true, data: result.data };
  const errors = result.error.issues.map(e => `${e.path.join('.')}: ${e.message}`).join('; ');
  return { success: false, error: errors };
}

// ─── Multi-unit line snapshot (shared by all 6 document line schemas) ────
// unitId = chosen product_units row; unitFactor = frozen factor;
// baseQuantity = qty in base unit (server recomputes if missing).
export const lineUnitFields = {
  unitId: uuidSchema.optional(),
  unitFactor: z.number().positive().optional(),
  baseQuantity: currencyAmountSchema.optional(),
  // Display-only snapshot of the resolved unit name — the tool layer fills
  // it after resolveLineUnits; zod must not strip it (U2 regression guard).
  unitName: z.string().max(80).optional(),
};

export const idCompanySchema = z.object({
  id: uuidSchema,
  companyId: companyIdSchema,
});

// ─── Company profile (shared by onboarding, settings page, and seed) ────────
// Single source of truth for which company fields the app accepts and their
// limits. Column sizes mirror drizzle/0000_init.sql (companies table).
export const companyProfileSchema = z.object({
  name: nonEmptyString,
  nameEn: z.string().max(255).optional().or(z.literal('')),
  currency: z.string().length(3),
  taxNumber: z.string().max(50).optional().or(z.literal('')),
  address: z.string().max(1000).optional().or(z.literal('')),
  phone: phoneSchema,
  email: emailSchema,
  logoUrl: z.string().max(4_000_000).optional().or(z.literal('')),
  dateFormat: z.string().max(20).optional().or(z.literal('')),
  decimalPlaces: z.number().int().min(0).max(6).optional(),
  calendar: z.enum(['gregorian', 'hijri']).optional(),
  fiscalYearStart: dateSchema.optional().or(z.literal('')),
});

export const createCompanySchema = companyProfileSchema;

export const updateCompanySchema = companyProfileSchema;

export const createAccountSchema = z.object({
  companyId: companyIdSchema,
  code: z.string().min(1).max(20),
  nameAr: z.string().min(1).max(255),
  nameEn: z.string().max(255).optional(),
  parentId: uuidSchema.optional(),
  type: z.enum(['asset', 'liability', 'equity', 'revenue', 'expense']),
  nature: z.enum(['debit', 'credit']),
  isGroup: z.boolean().default(false),
  balance: currencyAmountSchema.default(0),
  /** Opening balance posted through Opening Balance Equity (31201). */
  openingAmount: currencyAmountSchema.optional(),
  openingDirection: z.enum(['debit', 'credit']).optional(),
  /** YYYY-MM-DD — defaults to the entry date (today) when omitted. */
  openingDate: dateSchema.optional(),
  openingBalancePosted: z.boolean().optional(),
  isActive: z.boolean().default(true),
});

export const createTransactionSchema = z.object({
  companyId: companyIdSchema,
  date: dateSchema,
  reference: z.string().max(100).optional(),
  description: z.string().max(2000).optional(),
  totalAmount: currencyAmountSchema,
  status: z.enum(['draft', 'posted', 'cancelled']).default('draft'),
  entries: z.array(z.object({
    accountId: uuidSchema,
    debit: currencyAmountSchema,
    credit: currencyAmountSchema,
    memo: z.string().max(500).optional(),
  })).min(1),
});

export const createReceiptVoucherSchema = z.object({
  companyId: companyIdSchema,
  voucherNumber: nonEmptyString,
  /** Optional paper voucher number (printed document reference). */
  reference: z.string().max(100).optional(),
  /** P0-9 idempotency key — ctx.idempotencyKey from the AI write tool. */
  idempotencyKey: z.string().max(200).optional(),
  date: dateSchema,
  customerId: uuidSchema,
  invoiceId: uuidSchema.optional(),
  amount: currencyAmountSchema,
  amountApplied: currencyAmountSchema.optional(),
  paymentMethod: z.string().max(50),
  cashBoxId: uuidSchema.optional(),
  checkNumber: z.string().max(50).optional(),
  checkDate: dateSchema.optional(),
  notes: z.string().max(2000).optional(),
  currencyCode: z.string().length(3).optional(),
  exchangeRate: currencyAmountSchema.optional(),
  baseCurrencyAmount: currencyAmountSchema.optional(),
  baseCurrencyApplied: currencyAmountSchema.optional(),
  status: z.enum(['draft', 'posted', 'cancelled']).default('draft'),
});

export const createPaymentVoucherSchema = z.object({
  companyId: companyIdSchema,
  voucherNumber: nonEmptyString,
  /** Optional paper voucher number (printed document reference). */
  reference: z.string().max(100).optional(),
  /** P0-9 idempotency key — ctx.idempotencyKey from the AI write tool. */
  idempotencyKey: z.string().max(200).optional(),
  date: dateSchema,
  supplierId: uuidSchema.optional(),
  partyType: z.enum(['customer', 'supplier', 'employee']).optional(),
  partyId: uuidSchema.optional(),
  invoiceId: uuidSchema.optional(),
  expenseAccountId: uuidSchema.optional(),
  amount: currencyAmountSchema,
  amountApplied: currencyAmountSchema.optional(),
  paymentMethod: z.string().max(50),
  cashBoxId: uuidSchema.optional(),
  checkNumber: z.string().max(50).optional(),
  checkDate: dateSchema.optional(),
  notes: z.string().max(2000).optional(),
  currencyCode: z.string().length(3).optional(),
  exchangeRate: currencyAmountSchema.optional(),
  baseCurrencyAmount: currencyAmountSchema.optional(),
  baseCurrencyApplied: currencyAmountSchema.optional(),
  status: z.enum(['draft', 'posted', 'cancelled']).default('draft'),
});

export const createCustomerSchema = z.object({
  companyId: companyIdSchema,
  code: z.string().max(50).optional(),
  name: nonEmptyString,
  phone: phoneSchema,
  email: emailSchema,
  address: z.string().max(1000).nullish(),
  taxNumber: z.string().max(50).nullish(),
  creditLimit: currencyAmountSchema.optional(),
  balance: currencyAmountSchema.default(0),
  openingBalance: currencyAmountSchema.optional(),
  openingBalancePosted: z.boolean().optional(),
  /** YYYY-MM-DD — defaults to the entry date (today) when omitted. */
  openingDate: dateSchema.optional(),
  isActive: z.boolean().default(true),
});

export const createInvoiceSchema = z.object({
  companyId: companyIdSchema,
  invoiceNumber: nonEmptyString,
  /** Optional paper invoice number (printed document reference). */
  reference: z.string().max(100).optional(),
  customerId: uuidSchema,
  date: dateSchema,
  dueDate: dateSchema.optional(),
  subtotal: currencyAmountSchema,
  discountAmount: currencyAmountSchema.optional(),
  vatAmount: currencyAmountSchema.optional(),
  totalAmount: currencyAmountSchema,
  paidAmount: currencyAmountSchema.optional(),
  currencyCode: z.string().length(3).optional(),
  exchangeRate: currencyAmountSchema.optional(),
  baseCurrencyAmount: currencyAmountSchema.optional(),
  baseCurrencyPaid: currencyAmountSchema.optional(),
  paymentType: z.enum(['cash', 'credit']).optional(),
  cashBoxId: uuidSchema.optional(),
  /** P0-9 idempotency key — ctx.idempotencyKey from the AI write tool. */
  idempotencyKey: z.string().max(200).optional(),
  status: z.enum(['draft', 'posted', 'paid', 'partially_paid', 'cancelled']).default('draft'),
  notes: z.string().max(2000).optional(),
  lines: z.array(z.object({
    productId: uuidSchema,
    quantity: currencyAmountSchema,
    ...lineUnitFields,
    unitPrice: currencyAmountSchema,
    lineTotal: currencyAmountSchema,
    currencyCode: z.string().length(3).optional(),
    exchangeRate: currencyAmountSchema.optional(),
    baseCurrencyLineTotal: currencyAmountSchema.optional(),
  })).min(1),
});

export const createQuotationSchema = z.object({
  companyId: companyIdSchema,
  quotationNumber: nonEmptyString,
  reference: z.string().max(100).optional(),
  customerId: uuidSchema,
  date: dateSchema,
  expiryDate: dateSchema.optional(),
  totalAmount: currencyAmountSchema,
  paymentType: z.enum(['cash', 'credit']).optional(),
  cashBoxId: uuidSchema.optional(),
  status: z.enum(['draft', 'sent', 'accepted', 'rejected', 'converted']).default('draft'),
  notes: z.string().max(2000).optional(),
  lines: z.array(z.object({
    productId: uuidSchema,
    quantity: currencyAmountSchema,
    ...lineUnitFields,
    unitPrice: currencyAmountSchema,
    discountPercent: percentageSchema.optional(),
    lineTotal: currencyAmountSchema,
  })).min(1),
});

export const createSalesReturnSchema = z.object({
  companyId: companyIdSchema,
  returnNumber: nonEmptyString,
  reference: z.string().max(100).optional(),
  invoiceId: uuidSchema.optional(),
  customerId: uuidSchema,
  date: dateSchema,
  subtotal: currencyAmountSchema,
  vatAmount: currencyAmountSchema.optional(),
  totalAmount: currencyAmountSchema,
  reason: z.string().max(1000).optional(),
  paymentType: z.enum(['cash', 'credit']).optional(),
  cashBoxId: uuidSchema.optional(),
  status: z.enum(['draft', 'posted', 'cancelled']).default('draft'),
  notes: z.string().max(2000).optional(),
  lines: z.array(z.object({
    productId: uuidSchema,
    quantity: currencyAmountSchema,
    ...lineUnitFields,
    unitPrice: currencyAmountSchema,
    lineTotal: currencyAmountSchema,
  })).min(1),
});

export const createSupplierSchema = z.object({
  companyId: companyIdSchema,
  code: z.string().max(50).optional(),
  name: nonEmptyString,
  phone: phoneSchema,
  email: emailSchema,
  address: z.string().max(1000).nullish(),
  taxNumber: z.string().max(50).nullish(),
  balance: currencyAmountSchema.default(0),
  openingBalance: currencyAmountSchema.optional(),
  openingBalancePosted: z.boolean().optional(),
  /** YYYY-MM-DD — defaults to the entry date (today) when omitted. */
  openingDate: dateSchema.optional(),
  isActive: z.boolean().default(true),
});

export const createPurchaseInvoiceSchema = z.object({
  companyId: companyIdSchema,
  invoiceNumber: nonEmptyString,
  /** Optional paper invoice number (printed document reference). */
  reference: z.string().max(100).optional(),
  supplierId: uuidSchema,
  purchaseOrderId: uuidSchema.optional(),
  date: dateSchema,
  dueDate: dateSchema.optional(),
  subtotal: currencyAmountSchema,
  discountAmount: currencyAmountSchema.optional(),
  vatAmount: currencyAmountSchema.optional(),
  totalAmount: currencyAmountSchema,
  paidAmount: currencyAmountSchema.optional(),
  currencyCode: z.string().length(3).optional(),
  exchangeRate: currencyAmountSchema.optional(),
  baseCurrencyAmount: currencyAmountSchema.optional(),
  baseCurrencyPaid: currencyAmountSchema.optional(),
  paymentType: z.enum(['cash', 'credit']).optional(),
  cashBoxId: uuidSchema.optional(),
  /** Phase-1 idempotency key — ctx.idempotencyKey from the AI write tool. */
  idempotencyKey: z.string().max(200).optional(),
  status: z.enum(['draft', 'posted', 'paid', 'partially_paid', 'cancelled']).default('draft'),
  notes: z.string().max(2000).optional(),
  lines: z.array(z.object({
    productId: uuidSchema.optional(),
    description: z.string().max(1000).optional(),
    quantity: currencyAmountSchema,
    ...lineUnitFields,
    unitPrice: currencyAmountSchema,
    lineTotal: currencyAmountSchema,
    currencyCode: z.string().length(3).optional(),
    exchangeRate: currencyAmountSchema.optional(),
    baseCurrencyLineTotal: currencyAmountSchema.optional(),
  })).min(1),
});

export const createPurchaseOrderSchema = z.object({
  companyId: companyIdSchema,
  orderNumber: nonEmptyString,
  reference: z.string().max(100).optional(),
  supplierId: uuidSchema,
  date: dateSchema,
  expectedDate: dateSchema.optional(),
  totalAmount: currencyAmountSchema,
  paymentType: z.enum(['cash', 'credit']).optional(),
  cashBoxId: uuidSchema.optional(),
  status: z.enum(['draft', 'sent', 'partially_received', 'received', 'invoiced', 'cancelled']).default('draft'),
  notes: z.string().max(2000).optional(),
  lines: z.array(z.object({
    productId: uuidSchema.optional(),
    description: z.string().max(1000).optional(),
    quantity: currencyAmountSchema,
    ...lineUnitFields,
    unitPrice: currencyAmountSchema,
    lineTotal: currencyAmountSchema,
    receivedQuantity: currencyAmountSchema.optional(),
  })).optional(),
});

export const createPurchaseReturnSchema = z.object({
  companyId: companyIdSchema,
  returnNumber: nonEmptyString,
  reference: z.string().max(100).optional(),
  invoiceId: uuidSchema.optional(),
  supplierId: uuidSchema,
  date: dateSchema,
  subtotal: currencyAmountSchema,
  vatAmount: currencyAmountSchema.optional(),
  totalAmount: currencyAmountSchema,
  paymentType: z.enum(['cash', 'credit']).optional(),
  cashBoxId: uuidSchema.optional(),
  status: z.enum(['draft', 'posted', 'cancelled']).default('draft'),
  notes: z.string().max(2000).optional(),
  reason: z.string().max(1000).optional(),
  lines: z.array(z.object({
    productId: uuidSchema.optional(),
    description: z.string().max(1000).optional(),
    quantity: currencyAmountSchema,
    ...lineUnitFields,
    unitPrice: currencyAmountSchema,
    lineTotal: currencyAmountSchema,
  })).min(1),
});

export const createProductSchema = z.object({
  companyId: companyIdSchema,
  // Auto-generated from document_sequences (PRD-) by the API when omitted.
  code: z.string().min(1).max(50).optional(),
  nameAr: nonEmptyString,
  nameEn: z.string().max(255).optional(),
  barcode: z.string().max(100).optional(),
  sku: z.string().max(100).optional(),
  unit: z.string().max(50).default('piece'),
  categoryId: uuidSchema.optional(),
  categoryIds: z.array(uuidSchema).optional(),
  productTypeId: uuidSchema.optional(),
  costPrice: currencyAmountSchema,
  // Phase 1: zod strips unknown keys silently — the standard cost MUST be
  // declared or product saves would drop it without any error. It accepts
  // null and undefined — the editor omits it when there is no standard cost.
  standardCost: currencyAmountSchema.nullish(),
  salePrice: currencyAmountSchema,
  isActive: z.boolean().default(true),
  image: z.string().optional(),
  minStock: currencyAmountSchema.optional(),
  maxStock: currencyAmountSchema.optional(),
  reorderPoint: currencyAmountSchema.optional(),
  openingStockQty: currencyAmountSchema.optional(),
  openingWarehouseId: uuidSchema.nullable().optional(),
  openingStockPosted: z.boolean().optional(),
  /** YYYY-MM-DD — defaults to the entry date (today) when omitted. */
  openingDate: dateSchema.optional(),
  createdBy: uuidSchema.optional(),
  updatedBy: uuidSchema.optional(),
});

export const createWarehouseSchema = z.object({
  companyId: companyIdSchema,
  name: nonEmptyString,
  code: z.string().max(20).optional(),
  branchId: uuidSchema.optional(),
  isActive: z.boolean().default(true),
});

export const createProductUnitSchema = z.object({
  companyId: companyIdSchema,
  productId: uuidSchema,
  unitId: uuidSchema,
  factor: z.number().positive().multipleOf(0.000001),
  salePrice: currencyAmountSchema.optional(),
  purchasePrice: currencyAmountSchema.optional(),
  barcode: z.string().max(100).optional(),
  isBase: z.boolean().optional(),
  isDefaultSale: z.boolean().optional(),
  isDefaultPurchase: z.boolean().optional(),
});

export const updateProductUnitSchema = z.object({
  unitId: uuidSchema.optional(),
  factor: z.number().positive().multipleOf(0.000001).optional(),
  salePrice: currencyAmountSchema.optional(),
  purchasePrice: currencyAmountSchema.optional(),
  barcode: z.string().max(100).optional().nullable(),
  isBase: z.boolean().optional(),
  isDefaultSale: z.boolean().optional(),
  isDefaultPurchase: z.boolean().optional(),
});

export const createStockTransferSchema = z.object({
  companyId: companyIdSchema,
  fromWarehouseId: uuidSchema,
  toWarehouseId: uuidSchema,
  date: dateSchema,
  transferNumber: z.string().max(50).optional(),
  reference: z.string().max(100).optional(),
  notes: z.string().max(2000).optional(),
  status: z.enum(['draft', 'pending', 'completed', 'cancelled']).default('draft'),
  productId: uuidSchema.optional(),
  quantity: currencyAmountSchema.optional(),
  lines: z.array(z.object({
    productId: uuidSchema,
    quantity: currencyAmountSchema.positive(),
  })).optional(),
}).refine(d => d.fromWarehouseId !== d.toWarehouseId, {
  message: 'مستودع المصدر والوجهة يجب أن يكونا مختلفين',
  path: ['toWarehouseId'],
});

export const createStockAdjustmentSchema = z.object({
  companyId: companyIdSchema,
  date: dateSchema,
  productId: uuidSchema.optional(), // optional when multi-line `lines` provided
  warehouseId: uuidSchema.optional(),
  systemQty: currencyAmountSchema.default(0),
  actualQty: currencyAmountSchema.default(0),
  // Adjustment variance is signed: negative = shortage, positive = surplus.
  difference: z.number().default(0),
  unitCost: currencyAmountSchema.optional(),
  reason: z.string().max(2000).optional(),
  status: z.enum(['draft', 'pending', 'approved', 'rejected', 'posted']).default('draft'),
  // Multi-line (تسوية مخزنية بأكثر من صنف). When `lines` non-empty, header
  // product fields are optional; per-line product/warehouse/qty drive stock.
  lines: z.array(z.object({
    productId: uuidSchema,
    warehouseId: uuidSchema.optional(),
    systemQty: currencyAmountSchema.default(0),
    actualQty: currencyAmountSchema.default(0),
    // Signed variance: negative = shortage, positive = surplus.
    difference: z.number().optional(),
    unitCost: currencyAmountSchema.optional(),
    reason: z.string().max(2000).optional(),
  })).optional(),
}).refine(
  (d) => d.productId !== undefined || (Array.isArray(d.lines) && d.lines.length > 0),
  { message: 'productId or at least one line is required', path: ['productId'] },
);

export const createInventoryTransactionSchema = z.object({
  companyId: companyIdSchema,
  date: dateSchema,
  // P1 fix: signed adjustment directions (see InventoryTransaction).
  type: z.enum(['in', 'out', 'adjustment', 'adjustment_in', 'adjustment_out', 'transfer']),
  productId: uuidSchema,
  warehouseId: uuidSchema,
  quantity: currencyAmountSchema.positive(),
  reference: z.string().max(100).optional(),
  notes: z.string().max(2000).optional(),
});

// Multi-line inventory document (صرف/توريد بأكثر من صنف): header + lines,
// one atomic transaction, one shared reference. `warehouseId` per line
// falls back to the document `warehouseId`. Per-line `quantity` is base units.
export const createInventoryTransactionsSchema = z.object({
  companyId: companyIdSchema,
  date: dateSchema,
  type: z.enum(['in', 'out', 'adjustment', 'adjustment_in', 'adjustment_out', 'transfer']),
  warehouseId: uuidSchema.optional(),
  reference: z.string().max(100).optional(),
  notes: z.string().max(2000).optional(),
  lines: z.array(z.object({
    productId: uuidSchema,
    warehouseId: uuidSchema.optional(),
    quantity: currencyAmountSchema.positive(),
    notes: z.string().max(2000).optional(),
  })).min(1),
});

export const createProductCategorySchema = z.object({
  companyId: companyIdSchema,
  name: nonEmptyString,
  parentId: uuidSchema.optional(),
});

export const createEmployeeSchema = z.object({
  companyId: companyIdSchema,
  employeeNumber: nonEmptyString,
  fullName: nonEmptyString,
  nationalId: z.string().max(50).optional(),
  phone: phoneSchema,
  email: emailSchema,
  address: z.string().max(1000).optional(),
  departmentId: uuidSchema.optional(),
  position: z.string().max(100).optional(),
  grade: z.string().max(50).optional(),
  hireDate: dateSchema.optional(),
  terminationDate: dateSchema.optional(),
  baseSalary: currencyAmountSchema.optional(),
  openingBalance: currencyAmountSchema.optional(),
  openingBalancePosted: z.boolean().optional(),
  isActive: z.boolean().default(true),
  photoUrl: z.string().max(2000000).optional(),
  attachments: z.array(z.string()).optional(),
});

export const createLeadSchema = z.object({
  companyId: companyIdSchema,
  name: nonEmptyString,
  phone: phoneSchema,
  email: emailSchema,
  company: z.string().max(255).optional(),
  source: z.string().max(100).optional(),
  status: z.enum(['new', 'contacted', 'qualified', 'converted', 'lost']).default('new'),
  rating: z.enum(['hot', 'warm', 'cold']).default('warm'),
  estimatedValue: currencyAmountSchema.optional(),
  assignedTo: uuidSchema.optional(),
  notes: z.string().max(2000).optional(),
});

export const updateLeadSchema = z.object({
  name: nonEmptyString.optional(),
  phone: phoneSchema,
  email: emailSchema,
  company: z.string().max(255).optional(),
  source: z.string().max(100).optional(),
  status: z.enum(['new', 'contacted', 'qualified', 'converted', 'lost']).optional(),
  rating: z.enum(['hot', 'warm', 'cold']).optional(),
  estimatedValue: currencyAmountSchema.optional(),
  assignedTo: uuidSchema.optional().nullable(),
  notes: z.string().max(2000).optional(),
});

export const createOpportunitySchema = z.object({
  companyId: companyIdSchema,
  name: nonEmptyString,
  value: currencyAmountSchema.default(0),
  stage: z.enum(['new', 'qualified', 'proposal', 'negotiation', 'won', 'lost']).default('new'),
  probability: percentageSchema.optional(),
  expectedCloseDate: dateSchema.optional(),
  leadId: uuidSchema.optional().nullable(),
  customerId: uuidSchema.optional().nullable(),
  assignedTo: uuidSchema.optional().nullable(),
  notes: z.string().max(2000).optional(),
});

export const updateOpportunitySchema = z.object({
  name: nonEmptyString.optional(),
  value: currencyAmountSchema.optional(),
  stage: z.enum(['new', 'qualified', 'proposal', 'negotiation', 'won', 'lost']).optional(),
  probability: percentageSchema.optional(),
  expectedCloseDate: dateSchema.optional(),
  leadId: uuidSchema.optional().nullable(),
  customerId: uuidSchema.optional().nullable(),
  assignedTo: uuidSchema.optional().nullable(),
  notes: z.string().max(2000).optional(),
});

export const createTaskSchema = z.object({
  companyId: companyIdSchema,
  title: nonEmptyString,
  description: z.string().max(2000).optional(),
  dueDate: dateSchema.optional(),
  priority: z.enum(['low', 'medium', 'high']).default('medium'),
  status: z.enum(['pending', 'completed', 'cancelled']).default('pending'),
  leadId: uuidSchema.optional().nullable(),
  opportunityId: uuidSchema.optional().nullable(),
  customerId: uuidSchema.optional().nullable(),
  assignedTo: uuidSchema.optional().nullable(),
});

export const updateTaskSchema = z.object({
  title: nonEmptyString.optional(),
  description: z.string().max(2000).optional(),
  dueDate: dateSchema.optional(),
  priority: z.enum(['low', 'medium', 'high']).optional(),
  status: z.enum(['pending', 'completed', 'cancelled']).optional(),
  leadId: uuidSchema.optional().nullable(),
  opportunityId: uuidSchema.optional().nullable(),
  customerId: uuidSchema.optional().nullable(),
  assignedTo: uuidSchema.optional().nullable(),
});

export const createActivitySchema = z.object({
  companyId: companyIdSchema,
  type: z.enum(['call', 'meeting', 'email', 'visit', 'note']),
  subject: nonEmptyString,
  description: z.string().max(2000).optional(),
  activityDate: z.string().min(1),
  durationMinutes: z.number().int().min(0).optional(),
  leadId: uuidSchema.optional().nullable(),
  opportunityId: uuidSchema.optional().nullable(),
  customerId: uuidSchema.optional().nullable(),
  assignedTo: uuidSchema.optional().nullable(),
});

export const updateActivitySchema = z.object({
  type: z.enum(['call', 'meeting', 'email', 'visit', 'note']).optional(),
  subject: nonEmptyString.optional(),
  description: z.string().max(2000).optional(),
  activityDate: z.string().min(1).optional(),
  durationMinutes: z.number().int().min(0).optional(),
  leadId: uuidSchema.optional().nullable(),
  opportunityId: uuidSchema.optional().nullable(),
  customerId: uuidSchema.optional().nullable(),
  assignedTo: uuidSchema.optional().nullable(),
});

export const createBomSchema = z.object({
  companyId: companyIdSchema,
  productId: uuidSchema,
  version: nonEmptyString,
  isActive: z.boolean().default(true),
  outputQuantity: z.number().positive().default(1),
  totalCost: currencyAmountSchema.optional(),
  notes: z.string().max(2000).optional(),
  lines: z.array(z.object({
    materialId: uuidSchema,
    quantity: currencyAmountSchema,
    unitCost: currencyAmountSchema.optional(),
  })).min(1),
});

export const createWorkOrderSchema = z.object({
  companyId: companyIdSchema,
  orderNumber: nonEmptyString,
  productId: uuidSchema,
  bomId: uuidSchema.optional(),
  quantity: currencyAmountSchema,
  status: z.enum(['planned', 'in_progress', 'completed', 'cancelled']).default('planned'),
  plannedStartDate: dateSchema.optional(),
  plannedEndDate: dateSchema.optional(),
  totalCost: currencyAmountSchema.optional(),
  batchNumber: z.string().max(50).optional(),
  supervisorId: uuidSchema.optional().nullable(),
  productionCosts: z.array(z.object({
    category: z.enum(['labor', 'energy', 'packaging', 'other']),
    description: z.string().max(500).optional(),
    amount: currencyAmountSchema,
  })).optional(),
  notes: z.string().max(2000).optional(),
  lines: z.array(z.object({
    materialId: uuidSchema,
    plannedQuantity: currencyAmountSchema,
    unitCost: currencyAmountSchema.optional(),
  })).optional(),
});

// ─── POS module (نقاط البيع) ──────────────────────────────────────────────
export const openPosShiftSchema = z.object({
  companyId: companyIdSchema,
  cashBoxId: uuidSchema,
  openingAmount: currencyAmountSchema,
});

export const closePosShiftSchema = z.object({
  id: uuidSchema,
  companyId: companyIdSchema,
  countedAmount: currencyAmountSchema,
  notes: z.string().max(1000).optional(),
});

export const posCheckoutSchema = z.object({
  companyId: companyIdSchema,
  shiftId: uuidSchema,
  customerId: uuidSchema.nullable().optional().or(z.literal('')),
  // Optional at the schema level: pure-credit sales carry no box (the API
  // skips the GL lookup at cashAmount 0). Enforced below when cash > 0.
  cashBoxId: uuidSchema.nullable().optional().or(z.literal('')),
  subtotal: currencyAmountSchema,
  discountAmount: currencyAmountSchema.optional(),
  vatAmount: currencyAmountSchema.optional(),
  totalAmount: currencyAmountSchema,
  cashAmount: currencyAmountSchema,
  creditAmount: currencyAmountSchema,
  currencyCode: z.string().length(3).optional(),
  notes: z.string().max(2000).optional(),
  reference: z.string().max(100).optional(),
  lines: z.array(z.object({
    productId: uuidSchema,
    quantity: currencyAmountSchema,
    ...lineUnitFields,
    unitPrice: currencyAmountSchema,
    discountPercent: percentageSchema.optional(),
    vatPercent: percentageSchema.optional(),
    lineTotal: currencyAmountSchema,
  })).min(1),
}).refine((d) => Math.abs(d.cashAmount + d.creditAmount - d.totalAmount) < 0.0001, {
  message: 'cash + credit must equal total',
}).refine((d) => d.cashAmount > 0 || d.creditAmount > 0, {
  message: 'payment amount required',
}).refine((d) => {
  // Cash without a box has no GL leg to post to — credit-only needs none.
  if (d.cashAmount > 0) {
    const b = d.cashBoxId;
    if (!b || b === '') return false;
  }
  return true;
}, {
  message: 'cash box required for cash payment',
}).refine((d) => {
  if (d.creditAmount > 0) {
    const cid = d.customerId;
    if (!cid || cid === '00000000-0000-0000-0000-000000000000' || (typeof cid === 'string' && cid.trim() === '')) return false;
  }
  return true;
}, {
  message: 'customer required for credit',
});

export const posSettingsSchema = z.object({
  companyId: companyIdSchema,
  defaultCashBoxId: uuidSchema.nullable().optional(),
  receiptFooter: z.string().max(500).optional().or(z.literal('')),
  autoPrint: z.boolean().optional(),
  allowPriceEdit: z.boolean().optional(),
  allowDiscount: z.boolean().optional(),
  allowNegativeStock: z.boolean().optional(),
});

// ─── Fixed assets (Phase 5: straight-line + declining-balance) ──────────
export const fixedAssetMethodSchema = z.enum(['straight_line', 'declining_balance']);

export const assetFundingSchema = z.object({
  kind: z.enum(['cash', 'payable', 'opening']),
  cashBoxId: uuidSchema.optional(),
});

export const createFixedAssetSchema = z.object({
  companyId: companyIdSchema,
  code: z.string().min(1).max(50).optional(),
  nameAr: z.string().min(1).max(200),
  nameEn: z.string().max(200).optional().or(z.literal('')),
  category: z.string().max(100).optional().or(z.literal('')),
  purchaseDate: dateSchema,
  cost: z.number().positive().multipleOf(0.0001),
  salvageValue: currencyAmountSchema.optional().default(0),
  usefulLifeMonths: z.number().int().min(1).max(1200),
  method: fixedAssetMethodSchema,
  funding: assetFundingSchema,
  location: z.string().max(150).optional().or(z.literal('')),
  custodian: z.string().max(200).optional().or(z.literal('')),
  serialNumber: z.string().max(100).optional().or(z.literal('')),
  warrantyExpiry: dateSchema.optional().or(z.literal('')),
  notes: z.string().max(2000).optional().or(z.literal('')),
});

export const updateFixedAssetSchema = z.object({
  nameAr: z.string().min(1).max(200).optional(),
  nameEn: z.string().max(200).optional().or(z.literal('')),
  category: z.string().max(100).optional().or(z.literal('')),
  purchaseDate: dateSchema.optional(),
  salvageValue: currencyAmountSchema.optional(),
  usefulLifeMonths: z.number().int().min(1).max(1200).optional(),
  method: fixedAssetMethodSchema.optional(),
  location: z.string().max(150).optional().or(z.literal('')),
  custodian: z.string().max(200).optional().or(z.literal('')),
  serialNumber: z.string().max(100).optional().or(z.literal('')),
  warrantyExpiry: dateSchema.optional().or(z.literal('')).nullable().optional(),
  notes: z.string().max(2000).optional().or(z.literal('')),
});

export const depreciationRunSchema = z.object({
  companyId: companyIdSchema,
  year: z.number().int().min(2000).max(2100),
  month: z.number().int().min(1).max(12),
});

export const disposeFixedAssetSchema = z.object({
  companyId: companyIdSchema,
  id: uuidSchema,
  date: dateSchema.optional(),
  proceeds: currencyAmountSchema.optional().default(0),
  cashBoxId: uuidSchema.optional(),
  reason: z.string().min(3).max(500),
});

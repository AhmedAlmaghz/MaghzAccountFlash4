import type { DbAdapter, CompanySeedProfile } from './types';
import type { SessionInfo } from '@/modules/auth/types';
import { classifyPgFailure, pgFailureMessage } from '@/core/utils/pgErrors';

export interface ElectronDB extends PreloadDB {
  updateConfig?(config: { host?: string; port?: number | string; database?: string; user?: string; password?: string; databaseUrl?: string }): Promise<{ success: boolean; connectionId?: string; error?: string }>;
  testConnection?(config: { host?: string; port?: number | string; database?: string; user?: string; password?: string; databaseUrl?: string }): Promise<{ success: boolean; db?: string; version?: string; error?: string; code?: string }>;
  connections?: {
    list?: () => Promise<{ success: boolean; connections?: Array<Record<string, unknown>>; activeId?: string | null; error?: string; code?: string }>;
    save?: (payload: { name: string; databaseUrl: string; id?: string }) => Promise<{ success: boolean; connection?: Record<string, unknown>; error?: string; code?: string }>;
    remove?: (payload: { id: string }) => Promise<{ success: boolean; error?: string; code?: string }>;
    setActive?: (payload: { id: string | null }) => Promise<{ success: boolean; error?: string; code?: string }>;
    test?: (payload: { databaseUrl: string }) => Promise<{ success: boolean; db?: string; version?: string; error?: string; code?: string }>;
  };
  clearAll?(payload?: { confirm?: boolean; username?: string; password?: string }): Promise<{ success: boolean; error?: string }>;
  seedDefault?(adminPassword?: string, company?: CompanySeedProfile): Promise<{ success: boolean; companyId?: string; adminPassword?: string; error?: string }>;
  seedDemo?(adminPassword?: string, company?: CompanySeedProfile): Promise<{ success: boolean; companyId?: string; adminPassword?: string; error?: string }>;
  reset?(): Promise<{ success: boolean; error?: string }>;
  backupCompany?(): Promise<{ success: boolean; tables?: Record<string, Record<string, unknown>[]>; manifest?: { version: number; companyId: string; generatedAt: string; counts: Record<string, number>; checksum: string }; warnings?: string[]; error?: string }>;
  restoreCompany?(payload: { tables: Record<string, Record<string, unknown>[]>; manifest?: { version: number; companyId: string; generatedAt: string; counts: Record<string, number>; checksum: string }; remapCompanyId?: string }): Promise<{ success: boolean; restored?: number; warnings?: string[]; error?: string }>;

  // Typed RPC surface (Phase 4) — preferred over `_exec` for new code.
  // Each method sends a structured payload to a fixed SQL statement in
  // the main process; the renderer never composes SQL.
  reports?: {
    getDashboardData(payload: { from: string; to: string; trendFrom: string; monthly: boolean }): Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }>;
    getProfitAnalysis(payload: { from: string; to: string }): Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }>;
  };
  analytics?: {
    execute(payload: { detailSql: string; detailParams: unknown[]; countSql: string; countParams: unknown[]; totalsSql: string | null; totalsParams: unknown[] }): Promise<{ success: boolean; data?: { rows?: Record<string, unknown>[]; totalCount?: number; totalsRow?: Record<string, unknown> }; error?: string }>;
  };
  valuation?: {
    getMethod(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    setMethod(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getProductCosts(payload: { productIds: string[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOldestLayerCosts(payload: { productIds: string[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOpenLayers(payload: { productIds: string[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getFirstWarehouse(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getRichestWarehouse(payload: { productId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStockBalances(payload: { productIds: string[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    ensureOpeningLayers(payload: { asOfDate: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  accounting?: {
    getAccounts(payload?: { ownedByUserId?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    searchAccounts(payload: { tokens: string[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createAccount(payload: { companyId: string; code: string; nameAr: string; nameEn?: string; parentId?: string | null; type?: string; nature?: string; isGroup?: boolean; balance?: number; isActive?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // One channel, fixed slots. The company is the session's, so a caller
    // cannot read another tenant's ledger; the two date slots may be null.
    getLedger(payload: { accountId: string; companyId: string; startDate?: string | null; endDate?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getTransactions(payload: { companyId: string; includeDeleted?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    postTransaction(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getAccountById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateAccount(payload: { id: string; data: Record<string, unknown> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteAccount(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getTransactionById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReceiptVouchers(payload: { ownedByUserId?: string; includeDeleted?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPaymentVouchers(payload: { ownedByUserId?: string; includeDeleted?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getTransactionsPaginated(payload: { page?: number; pageSize?: number; status?: string; createdBy?: string; paymentMethod?: string; search?: string; includeDeleted?: boolean; reference?: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReceiptVouchersPaginated(payload: { page?: number; pageSize?: number; status?: string; createdBy?: string; paymentMethod?: string; search?: string; includeDeleted?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPaymentVouchersPaginated(payload: { page?: number; pageSize?: number; status?: string; createdBy?: string; paymentMethod?: string; search?: string; includeDeleted?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Guarded deletes (tranche 9b). The four refusal reasons are decided inside
    // the main process from one statement; the payload carries an id and nothing
    // else, so the caller cannot talk the guard into deleting a posted voucher.
    deleteReceiptVoucher(payload: { id: string; reason?: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deletePaymentVoucher(payload: { id: string; reason?: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    receiptVoucherCurrent(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    paymentVoucherCurrent(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateReceiptVoucher(payload: { id: string; data: Record<string, unknown> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updatePaymentVoucher(payload: { id: string; data: Record<string, unknown> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteTransaction(payload: { id: string; reason: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateTransaction(payload: { id: string; data: Record<string, unknown> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCashFlowAggregates(payload: { fromDate: string; toDate: string; beginDate: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    applyPaymentToInvoice(payload: { voucherId: string; invoiceId: string; amountApplied: number; baseCurrencyApplied: number; voucherType: 'receipt' | 'payment'; updatedBy?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getTransactionsOwned(payload: { ownedByUserId?: string | null; includeDeleted?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReceiptVoucherByIdempotencyKey(payload: { key: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createReceiptVoucher(payload: { voucher: Record<string, unknown> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPaymentVoucherByIdempotencyKey(payload: { key: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createPaymentVoucher(payload: { voucher: Record<string, unknown> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    voucherById(payload: { id: string; type: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    invoiceForVoucherApplication(payload: { id: string; kind: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    revalCurrencies(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    revalOpenInvoices(payload: { kind: string; baseCode: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Posting pre-flight reads (Phase 0 tranche 8a). Read-only, and the only
    // part of postingService that moves before the compensation gap is settled.
    getSalesInvoiceForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getSalesReturnForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPurchaseInvoiceForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPurchaseReturnForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createTransaction(payload: { data: { companyId: string; date: string; reference?: string; description?: string; totalAmount: number; status?: string; sourceType?: string | null; sourceId?: string | null; entries: Array<{ accountId: string; debit: number; credit: number; memo?: string }> } }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Fiscal-close checklist reads (session company in the main process).
    closeChecklistCore(payload: { startDate: string; endDate: string; year: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    closeChecklistAssets(payload: { endDate: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Fiscal-period reads (session company in the main process).
    fiscalYearStart(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    coveringPeriods(payload: { date: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    periodList(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    closePreviewRows(payload: { startDate: string; endDate: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Pre-write CLS probes (session company in the main process).
    txByReference(payload: { reference: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getVoucherById(payload: { id: string; kind: 'receipt' | 'payment' }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLegsByReference(payload: { reference: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    clsLegs(payload: { reference: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    clsRefs(payload: { reference: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    annualPeriodStatus(payload: { year: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    closedAnnualPeriodId(payload: { startDate: string; endDate: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    periodGuard(payload: { kind: 'laterClosed' | 'earlierOpen' | 'openSubperiod'; year: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    periodGuardByEnd(payload: { kind: 'earlierOpenByEnd' | 'laterClosedByEnd'; endDate: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    periodUpsert(payload: { year: number; periodType: string; startDate: string; endDate: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    periodById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    setPeriodStatus(payload: { id: string; status: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    reopenPeriodStatus(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  inventory?: {
    getWarehouses(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStock(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStockDetailed(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStockTransfers(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInventoryTransactions(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStockAdjustments(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getProductsPaginated(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getProductsForSelect(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    setProductStandardCost(payload: { id: string; standardCost: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createWarehouse(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getProductStock(payload: { productId: string; warehouseId?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createProductCategory(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateProductCategory(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInventoryKpisAggregates(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStockTransferLines(payload: { transferId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createStockTransfer(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    completeStockTransfer(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStockAdjustmentForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStockAdjustmentLinesForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateProduct(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createInventoryTransaction(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createInventoryTransactions(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createStockAdjustment(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInventoryTransactionsPaginated(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStockTransfersPaginated(payload: { page: number; pageSize: number; status?: string | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStockAdjustmentsPaginated(payload: { page: number; pageSize: number; status?: string | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteProduct(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteStockTransfer(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteInventoryTransaction(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteProductCategory(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteStockAdjustment(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // No approver argument: the main process stamps the session identity.
    approveStockAdjustment(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Partial updates (tranche 9b): send only the keys that changed. The COLUMN
    // list is decided in the main process, so no field here can name one.
    // `updateStockAdjustment` deliberately has no `status`: a status flip without
    // the journal entry and stock movement is what postStockAdjustment is for.
    updateWarehouse(payload: { id: string; name?: string; code?: string; branchId?: string | null; isActive?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateStockAdjustment(payload: { id: string; systemQty?: number; actualQty?: number; difference?: number; reason?: string; unitCost?: number; warehouseId?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteWarehouse(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCategories(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getProducts(payload: { companyId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createProduct(payload: { companyId: string; code: string; nameAr: string; nameEn?: string; barcode?: string | null; sku?: string | null; unit?: string | null; categoryId?: string | null; productTypeId?: string | null; costPrice?: number; salePrice?: number; isActive?: boolean; createdBy?: string | null; updatedBy?: string | null; image?: string | null; minStock?: number | null; maxStock?: number | null; reorderPoint?: number | null; standardCost?: number | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createProductCategories(payload: { productId: string; categoryIds: string[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getProductUnits(payload: { productId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    ensureBaseProductUnit(payload: { productId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createProductUnit(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateProductUnit(payload: { data: Record<string, unknown> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteProductUnit(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  contacts?: {
    getCustomers(payload: { companyId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getSuppliers(payload: { companyId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createCustomer(payload: { companyId: string; code?: string | null; name: string; phone?: string | null; email?: string | null; address?: string | null; taxNumber?: string | null; balance?: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createSupplier(payload: { companyId: string; code?: string | null; name: string; phone?: string | null; email?: string | null; address?: string | null; taxNumber?: string | null; balance?: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  // Phase 4 slice 7 — CRM typed RPC. Session-derived companyId + audit
  // userId from the authenticated session. The renderer payload carries
  // only the editable fields + filter values.
  crm?: {
    getLeads(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLeadConversionStats(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPipelineStats(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCrmDashboardKpis(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOpportunityStageBreakdown(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLeadKpis(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOpportunityKpis(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getTaskKpis(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getActivityKpis(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    findExactLeadDuplicate(payload: { name: string; phone?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLeadsPaginated(payload: { page: number; pageSize: number; status?: string | null; assignedTo?: string | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLeadById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createLead(payload: { name: string; phone?: string | null; email?: string | null; company?: string | null; source?: string | null; status?: string; rating?: string; estimatedValue?: number | null; assignedTo?: string | null; notes?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateLead(payload: { id: string; name?: string; phone?: string | null; email?: string | null; company?: string | null; source?: string | null; status?: string; rating?: string; estimatedValue?: number | null; assignedTo?: string | null; notes?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteLead(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    convertLeadToCustomer(payload: { id: string; name: string; phone?: string | null; email?: string | null; customerCode?: string | null; address?: string | null; taxNumber?: string | null; creditLimit?: number; createOpportunity?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOpportunities(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOpportunityById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOpportunitiesPaginated(payload: { page: number; pageSize: number; stage?: string | null; assignedTo?: string | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createOpportunity(payload: { name: string; leadId?: string | null; customerId?: string | null; value: number; stage?: string; probability?: number | null; expectedCloseDate?: string | null; assignedTo?: string | null; notes?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateOpportunity(payload: { id: string; name?: string; value?: number; stage?: string; probability?: number | null; expectedCloseDate?: string | null; leadId?: string | null; customerId?: string | null; assignedTo?: string | null; notes?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteOpportunity(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getTasks(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getTasksPaginated(payload: { page: number; pageSize: number; status?: string | null; priority?: string | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createTask(payload: { title: string; description?: string | null; dueDate?: string | null; priority?: string; status?: string; opportunityId?: string | null; leadId?: string | null; customerId?: string | null; assignedTo?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateTask(payload: { id: string; title?: string; description?: string | null; dueDate?: string | null; priority?: string; status?: string; opportunityId?: string | null; leadId?: string | null; customerId?: string | null; assignedTo?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteTask(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getActivities(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getActivitiesPaginated(payload: { page: number; pageSize: number; type?: string | null; assignedTo?: string | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createActivity(payload: { type: string; subject: string; description?: string | null; activityDate: string; durationMinutes?: number | null; leadId?: string | null; opportunityId?: string | null; customerId?: string | null; assignedTo?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateActivity(payload: { id: string; type?: string; subject?: string; description?: string | null; activityDate?: string | null; durationMinutes?: number | null; leadId?: string | null; opportunityId?: string | null; customerId?: string | null; assignedTo?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteActivity(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  // Phase 4 slice 8 — Manufacturing typed RPC. Session-derived companyId +
  // audit userId; the renderer payload carries only editable fields + filters.
  // updateBom / updateWorkOrder run as transactions in the main process and
  // take their payload wrapped as { data }.
  manufacturing?: {
    getBoms(payload?: { ownedByUserId?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getAccountByCode(payload: { code: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    resolveAccount(payload: { functionKey: string; fallbackCode: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getProductTypeInventoryAccount(payload: { productId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getBomAvailabilityLines(payload: { bomId: string; batches: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getWorkOrderConsumptions(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getWorkOrderCostInputs(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    countWorkOrderBatches(payload: { prefix: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    workOrderBatchExists(payload: { batchNumber: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    reopenWorkOrder(payload: { id: string; status: string; updatedBy?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getStartConsumptions(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getFirstWarehouse(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    resolveIssueWarehouse(payload: { materialId: string; preferredWarehouseId?: string | null; quantity: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    startWorkOrder(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getWorkOrderForCompletion(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getAccountBalance(payload: { accountId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCompletionConsumptions(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getProductStockAndCost(payload: { productId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    completeWorkOrder(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getRichestStockWarehouse(payload: { materialId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    cancelWorkOrder(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getBomsPaginated(payload: { page: number; pageSize: number; search?: string | null; isActive?: boolean | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getBomById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createBom(payload: { productId: string; version: string; isActive?: boolean; totalCost?: number | null; notes?: string | null; lines?: { materialId: string; quantity: number; unitCost?: number | null }[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateBom(payload: { data: { id: string; productId?: string | null; version?: string; isActive?: boolean; totalCost?: number | null; notes?: string | null; lines?: { materialId?: string | null; quantity?: number | null; unitCost?: number | null }[] } }): Promise<{ success: boolean; error?: string }>;
    deleteBom(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getWorkOrders(payload?: { ownedByUserId?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getWorkOrdersPaginated(payload: { page: number; pageSize: number; status?: string | null; orderNumber?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getWorkOrderById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createWorkOrder(payload: { orderNumber: string; productId: string; bomId?: string | null; quantity: number; status?: string; plannedStartDate?: string | null; plannedEndDate?: string | null; totalCost?: number | null; notes?: string | null; lines?: { materialId: string; plannedQuantity: number; unitCost?: number | null }[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateWorkOrder(payload: { data: Record<string, unknown> }): Promise<{ success: boolean; error?: string }>;
    deleteWorkOrder(payload: { id: string; reason?: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    batchUpdateConsumptions(payload: { consumptions: { id: string; actualQuantity: number; actualUnitCost: number; unitCost?: number }[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateConsumption(payload: { id: string; actualQuantity?: number; actualUnitCost?: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getManufacturingKpis(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  // Phase 4 slice 9 — HR typed RPC. Session-derived companyId + audit
  // userId; the renderer payload carries only editable fields + filters.
  // `saveAttendance` is a transaction handler (no UNIQUE(employee_id, date)
  // on attendance, so fetch-then-upsert runs inside the main process).
  hr?: {
    getEmployees(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getEmployeesPaginated(payload: { page: number; pageSize: number; isActive?: boolean | null; departmentId?: string | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getEmployeeById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createEmployee(payload: { employeeNumber: string; fullName: string; nationalId?: string | null; phone?: string | null; email?: string | null; address?: string | null; departmentId?: string | null; position?: string | null; grade?: string | null; hireDate: string; terminationDate?: string | null; baseSalary?: number; isActive?: boolean; photoUrl?: string | null; attachments?: string[] | string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateEmployee(payload: { id: string; employeeNumber?: string; fullName?: string; nationalId?: string | null; phone?: string | null; email?: string | null; address?: string | null; departmentId?: string | null; position?: string | null; grade?: string | null; hireDate?: string | null; terminationDate?: string | null; baseSalary?: number; isActive?: boolean; photoUrl?: string | null; attachments?: string[] | string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteEmployee(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getAttendance(payload: { month: number; year: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getAttendancePaginated(payload: { page: number; pageSize: number; status?: string | null; employeeId?: string | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    saveAttendance(payload: { data: { records: Array<{ employeeId: string; date: string; checkIn?: string | null; checkOut?: string | null; overtimeHours?: number | null; status?: string; notes?: string | null }> } }): Promise<{ success: boolean; error?: string }>;
    getPayrollRuns(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPayrollRunsPaginated(payload: { page: number; pageSize: number; status?: string | null; month?: number | null; year?: number | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createPayrollRun(payload: { month: number; year: number; totalAmount?: number; status?: string; runNumber?: string | null; lines?: Array<{ employeeId: string; baseSalary?: number; allowances?: number; deductions?: number; overtime?: number; netSalary?: number }> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    postPayrollRun(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deletePayrollRun(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLeaves(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLeavesPaginated(payload: { page: number; pageSize: number; status?: string | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createLeave(payload: { employeeId: string; leaveType?: string; startDate: string; endDate: string; days?: number; status?: string; reason?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateLeaveStatus(payload: { id: string; status: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteLeave(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLeaveById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getHrPolicySettings(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getActivePayrollComponents(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getUsedLeaveDays(payload: { employeeId: string; leaveType: string; year: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPeriodUnpaidDays(payload: { employeeIds: string[]; start: string; end: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPeriodOvertime(payload: { employeeIds: string[]; month: number; year: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    resolveHrAccount(payload: { functionKey: string; fallbackCode: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getEmployeeHistoryRel(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPayrollRunById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getEndOfServiceById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPayrollRunByPeriod(payload: { month: number; year: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getEmployeesByIds(payload: { employeeIds: string[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getActiveEmployeesForPayroll(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOverlappingLeave(payload: { employeeId: string; start: string; end: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLiveEndOfService(payload: { employeeId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCashBoxAccount(payload: { cashBoxId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getActiveEmployeeSalaries(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLeaveProvisionBalance(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPayrollRunTotals(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getEndOfServices(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getEndOfServicesPaginated(payload: { page: number; pageSize: number; status?: string | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createEndOfService(payload: { employeeId: string; terminationDate: string; serviceYears?: number; lastSalary?: number; eosAmount?: number; reason?: string; status?: string; notes?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateEndOfServiceStatus(payload: { id: string; status: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteEndOfService(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getHrKpis(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Departments and payroll components (Phase 0 tranche 9). Partial updates
    // send only the keys the form changed; the channel decides the columns, so
    // no field here can name one. `createPayrollComponent` deliberately has no
    // affectGrossSalary/affectsTax/affectsSocialInsurance: those are derived
    // from `type` on the main side, and a payload that could set them would let
    // a caller reclassify a deduction and change every payroll total.
    getDepartments(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createDepartment(payload: { name: string; managerId?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateDepartment(payload: { id: string; name?: string; managerId?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteDepartment(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPayrollComponentsList(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createPayrollComponent(payload: { nameAr: string; nameEn?: string | null; code?: string | null; type: string; calculationMethod?: string; defaultAmount?: number; isActive?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updatePayrollComponent(payload: { id: string; nameAr?: string; nameEn?: string | null; code?: string | null; type?: string; calculationMethod?: string; defaultAmount?: number; isActive?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deactivatePayrollComponent(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  // Phase 4 slice 10 — Sales typed RPC. Session-derived companyId + audit
  // userId; updateInvoice / updateQuotation / updateReturn run as
  // transactions in the main process and take { data } payloads.
  sales?: {
    getCustomers(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInvoiceForPostingSnapshot(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInvoiceLinesForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturnForPostingSnapshot(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturnLinesForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCustomersPaginated(payload: { page: number; pageSize: number; isActive?: boolean | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCustomerById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLastPartyPrice(payload: { customerId: string; productId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createCustomer(payload: { code: string; name: string; phone?: string | null; email?: string | null; address?: string | null; taxNumber?: string | null; creditLimit?: number; balance?: number; isActive?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateCustomer(payload: { id: string; code?: string; name?: string; phone?: string | null; email?: string | null; address?: string | null; taxNumber?: string | null; creditLimit?: number; balance?: number; isActive?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteCustomer(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCustomerStatement(payload: { customerId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCustomerArAging(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInvoices(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOutstandingInvoicesForCustomer(payload: { customerId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPostedInvoicesWithLines(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInvoicesPaginated(payload: { page: number; pageSize: number; status?: string | null; customerId?: string | null; createdBy?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInvoiceById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createInvoice(payload: { invoiceNumber: string; customerId: string; date?: string | null; dueDate?: string | null; subtotal?: number; discountAmount?: number; vatAmount?: number; totalAmount: number; paidAmount?: number; currencyCode?: string; exchangeRate?: number; baseCurrencyAmount?: number; baseCurrencyPaid?: number; status?: string; paymentType?: string; cashBoxId?: string | null; bankAccountId?: string | null; notes?: string | null; lines?: Array<{ productId: string; quantity: number; unitPrice: number; discountPercent?: number; vatPercent?: number; lineTotal?: number; currencyCode?: string | null; exchangeRate?: number | null; baseCurrencyLineTotal?: number | null }> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateInvoice(payload: { data: Record<string, unknown> }): Promise<{ success: boolean; error?: string }>;
    deleteInvoice(payload: { id: string; reason?: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getQuotations(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getQuotationsPaginated(payload: { page: number; pageSize: number; status?: string | null; customerId?: string | null; quotationNumber?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getQuotationById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createQuotation(payload: { quotationNumber: string; customerId: string; date?: string | null; expiryDate?: string | null; totalAmount: number; status?: string; paymentType?: string; cashBoxId?: string | null; bankAccountId?: string | null; notes?: string | null; lines?: Array<{ productId: string; quantity: number; unitPrice: number; discountPercent?: number; lineTotal?: number }> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateQuotation(payload: { data: Record<string, unknown> }): Promise<{ success: boolean; error?: string }>;
    /**
     * Guarded draft→sent transition behind "Save & Send". `updateQuotation`
     * only edits draft rows and refuses any status but 'draft', so the send
     * cannot go through it.
     */
    sendQuotation(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    /**
     * Guarded quotation→invoice claim. `updateQuotation` cannot do this: it
     * refuses any status but 'draft' and only edits draft rows, so routing a
     * conversion through it silently failed on Electron.
     */
    claimQuotation(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    /** Compensating action: restore the pre-claim status if the invoice failed. */
    releaseQuotation(payload: { id: string; previousStatus: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteQuotation(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturns(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturnsPaginated(payload: { page: number; pageSize: number; status?: string | null; customerId?: string | null; returnNumber?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturnById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturnedQuantities(payload: { invoiceId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createReturn(payload: { returnNumber: string; customerId: string; invoiceId?: string | null; date?: string | null; subtotal?: number; vatAmount?: number; totalAmount: number; reason?: string | null; status?: string; paymentType?: string; cashBoxId?: string | null; bankAccountId?: string | null; notes?: string | null; lines?: Array<{ productId: string; quantity: number; unitPrice: number; lineTotal?: number }> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateReturn(payload: { data: Record<string, unknown> }): Promise<{ success: boolean; error?: string }>;
    deleteReturn(payload: { id: string; reason?: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  // Purchases typed RPC (AP mirror of the sales surface). Supplier ledger
  // reads (balance / statement / aging) are composed main-side.
  purchases?: {
    getSuppliers(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getSuppliersPaginated(payload: { page: number; pageSize: number; isActive?: boolean | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getSupplierById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getLastPartyPrice(payload: { supplierId: string; productId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getSupplierStatement(payload: { supplierId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getApAging(payload: { supplierId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getApAgingTotal(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInvoices(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOutstandingInvoicesForSupplier(payload: { supplierId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInvoicesPaginated(payload: { page: number; pageSize: number; status?: string | null; supplierId?: string | null; invoiceNumber?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInvoiceById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOrders(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOrdersPaginated(payload: { page: number; pageSize: number; status?: string | null; supplierId?: string | null; orderNumber?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOrderById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturns(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturnsPaginated(payload: { page: number; pageSize: number; status?: string | null; supplierId?: string | null; returnNumber?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturnById(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturnedQuantities(payload: { invoiceId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPurchasesKpis(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createSupplier(payload: { code: string; name: string; phone?: string | null; email?: string | null; address?: string | null; taxNumber?: string | null; balance?: number; isActive?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getInvoiceLinesForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateOrder(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateReturn(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    claimOrderForConversion(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    releaseOrderClaim(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createOrder(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteOrder(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteReturn(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturnForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReturnLinesForPosting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createReturn(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateSupplier(payload: { id: string; name?: string; code?: string; phone?: string | null; email?: string | null; address?: string | null; taxNumber?: string | null; balance?: number; isActive?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteSupplier(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createInvoice(payload: { invoiceNumber: string; supplierId: string; purchaseOrderId?: string | null; date?: string | null; dueDate?: string | null; subtotal?: number; discountAmount?: number; vatAmount?: number; totalAmount: number; paidAmount?: number; currencyCode?: string; exchangeRate?: number; baseCurrencyAmount?: number; baseCurrencyPaid?: number; status?: string; paymentType?: string; cashBoxId?: string | null; notes?: string | null; lines?: Array<{ productId: string; quantity: number; unitPrice: number; discountPercent?: number; vatPercent?: number; lineTotal?: number; currencyCode?: string | null; exchangeRate?: number | null; baseCurrencyLineTotal?: number | null }> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateInvoice(payload: { data: Record<string, unknown> }): Promise<{ success: boolean; error?: string }>;
    deleteInvoice(payload: { id: string; reason?: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  // POS typed RPC (module 13). Session-derived companyId + cashier userId.
  // checkout itself stays renderer-composed (journal machinery) and ships
  // through the guarded transaction channel; these cover products, shifts
  // and Z-report reads/writes.
  // Tax engine. Reads and period writes; the company id never leaves the
  // session, and the main process validates the settings keys against the
  // tax namespace so this surface cannot become a generic settings read.
  // The audit trail. Both directions take the company from the session —
  // the write used to accept one from the payload, so any authenticated
  // caller could file an entry against another company.
  audit?: {
    log(payload: { action: string; tableName: string; recordId: string; oldValues?: Record<string, unknown> | null; newValues?: Record<string, unknown> | null; ipAddress?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    list(payload?: { userId?: string; tableName?: string; action?: string; fromDate?: string; toDate?: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  tax?: {
    getContext(payload: { keys: string[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    setContext(payload: { entries: { key: string; value: string }[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    findPeriod(payload: { date: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    openPeriod(payload: { countryCode: string; periodType: string; startDate: string; endDate: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    setPeriodStatus(payload: { periodId: string; status: 'open' | 'closed' | 'filed' }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    listPeriods(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    vatLegs(payload: { outputAccountId: string; inputAccountId: string; startDate: string; endDate: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  // Fixed-asset register reads (summary / reconciliation / forecast rows).
  // Session-derived company in the main process; posting paths stay on the
  // guarded transaction channel.
  assets?: {
    summary(payload: { today: string; in30Days: string; status?: 'active' | 'disposed' | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    registerTotals(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    controlLegs(payload: { fixedAssetsAccountId: string; accumulatedAccountId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    forecastRows(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    listRows(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    byId(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    previewRows(payload: { asOf: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    previewRefs(payload: { references: string[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    paginatedCount(payload: { status?: 'active' | 'disposed' | null; search?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    paginatedRows(payload: { status?: 'active' | 'disposed' | null; search?: string | null; page: number; pageSize: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Pre-write journal probes (session company in the main process).
    txByReference(payload: { reference: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    txLegs(payload: { transactionId: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateFixedAsset(payload: { id: string; data: Record<string, unknown> }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteFixedAsset(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  pos?: {
    getProducts(payload?: { search?: string; limit?: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getActiveShift(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getShiftForClose(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getOpenShiftForCheckout(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    resolveWalkInCustomer(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    openShift(payload: { cashBoxId: string; openingAmount: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    closeShift(payload: { id: string; countedAmount: number; notes?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getShiftsPaginated(payload: { page: number; pageSize: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getShiftSummary(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getShiftInvoices(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getReceipt(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
  // Session-derived company scoping (Phase 4 slice 3). No company id in
  // payload; the main process uses the authenticated session. The renderer
  // can never reference another company's row.
  core?: {
    getCompany(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateCompany(payload: { name: string; nameEn?: string | null; currency?: string | null; taxNumber?: string | null; address?: string | null; phone?: string | null; email?: string | null; logoUrl?: string | null; dateFormat?: string | null; decimalPlaces?: number | null; calendar?: string | null; fiscalYearStart?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Phase 4 slice 6 — settings typed RPC. All handlers derive company_id
    // and audit user_id from the session; the renderer payload carries only
    // the editable fields.
    getCurrencies(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getAllCurrencies(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteCurrency(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    setDefaultCurrency(payload: { id: string }): Promise<{ success: boolean; error?: string }>;
    createCurrency(payload: { code: string; name: string; symbol?: string | null; exchangeRate?: number; isDefault?: boolean }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateCurrency(payload: { id: string; code?: string | null; name?: string | null; symbol?: string | null; exchangeRate?: number | null; isDefault?: boolean | null; isActive?: boolean | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getVatSettings(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateVatSettings(payload: { id: string; vatRate?: number | null; vatNumber?: string | null; isInclusive?: boolean | null; isActive?: boolean | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getAllVatSettings(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateVatSettingRow(payload: { id: string; name?: string | null; rate?: number | null; accountId?: string | null; isActive?: boolean | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    insertVatSettingRow(payload: { name: string; rate?: number | null; accountId?: string | null; isActive?: boolean | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteVatSetting(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getBranches(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createBranch(payload: { name: string; code?: string | null; address?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateBranch(payload: { id: string; name?: string | null; code?: string | null; address?: string | null; isActive?: boolean | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getSettings(payload?: { category?: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getAppSettings(payload?: Record<string, unknown>): Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }>;
    getDefaultAccountId(payload: { functionKey: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    findAccountByCode(payload: { code: string; namePatterns?: string[] }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    setSetting(payload: { key: string; value?: string | null; category?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteSetting(payload: { key: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Soft-delete register + restore (0018). Session-derived company in main.
    listDeletedDocuments(payload?: { documentType?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    restoreDocument(payload: { documentType: string; id: string; reason: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Document sequences (Phase 0 tranche 5). The numbering path is the most
    // load-bearing raw SQL left: every invoice/voucher/receipt runs through it,
    // and the main process owns the table + number-column maps so no identifier
    // is interpolated from a renderer payload.
    getDocumentSequences(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateDocumentSequence(payload: { id: string; prefix?: string | null; suffix?: string | null; startingNumber?: number | null; currentNumber?: number | null; incrementStep?: number | null; paddingLength?: number | null; yearReset?: boolean | null; isActive?: boolean | null; expectedVersion?: number | null; version?: number }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    peekNextDocumentNumber(payload: { documentType: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getNextDocumentNumber(payload: { documentType: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Reference data (Phase 0 tranche 7a). Read-only, company from the session,
    // and deliberately without an explicit permission: assertSqlAuthorized
    // already governs these tables exactly as it governed the raw statements.
    getProductTypes(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getUnits(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCashBoxes(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getCostCenters(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getPayrollComponents(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    getDefaultAccounts(payload?: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    // Reference data writes (Phase 0 tranche 7b). Writes return the new id from
    // RETURNING id, matching the adapter contract the fallback already used.
    createProductType(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateProductType(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteProductType(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createUnit(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateUnit(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteUnit(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createCashBox(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateCashBox(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteCashBox(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createCostCenter(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateCostCenter(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    deleteCostCenter(payload: { id: string }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    createPayrollComponent(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updatePayrollComponent(payload: Record<string, unknown>): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
    updateDefaultAccount(payload: { id: string; accountId?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  };
}

interface PreloadDB {
  ping(): Promise<{ success: boolean; message?: string; db?: string }>;
  /** Read-only existence probe for a configured server (see index.ts). */
  probeServer?(): Promise<{ success: boolean; configured: boolean; reachable: boolean; source: string; db?: string; error?: string }>;
  /** Sessionless company-existence probe (boot routing only, never row data). */
  hasCompany?(): Promise<{ success: boolean; exists?: boolean; error?: string }>;
  /** Sessionless multi-user probe (existing-DB onboarding: connect + login, no seeding). */
  hasUsers?(): Promise<{ success: boolean; hasUsers?: boolean; error?: string }>;
  _exec(sql: string, params?: unknown[]): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  _execBatch(queries: { sql: string; params?: unknown[] }[]): Promise<{ success: boolean; results?: unknown[][]; error?: string }>;
}

interface ElectronAuth {
  login(credentials: { username: string; password: string }): Promise<{
    success: boolean;
    user?: { id: string; companyId: string; username: string; role: string; roleId?: string; branchId?: string; email?: string; fullName?: string; phone?: string; photoUrl?: string; isActive: boolean };
    permissions?: string[];
    error?: string;
  }>;
  getSession(): Promise<{ success: boolean; user?: ElectronAuthUser; permissions?: string[] }>;
  logout(): Promise<{ success: boolean }>;
  listUsers(): Promise<{ success: boolean; data?: Record<string, unknown>[]; error?: string }>;
  getUserById(id: string): Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }>;
  createUser(data: Record<string, unknown>): Promise<{ success: boolean; id?: string; error?: string }>;
  updateUser(id: string, data: Record<string, unknown>): Promise<{ success: boolean; error?: string }>;
  resetPassword(id: string, password: string): Promise<{ success: boolean; error?: string }>;
  updateProfile(data: { fullName?: string | null; phone?: string | null; photoUrl?: string | null }): Promise<{ success: boolean; user?: ElectronAuthUser; error?: string }>;
  changePassword(currentPassword: string, newPassword: string): Promise<{ success: boolean; error?: string }>;
  deleteUser(id: string): Promise<{ success: boolean; error?: string }>;
  listRoles(): Promise<{ success: boolean; data?: Record<string, unknown>[]; error?: string }>;
  createRole(data: Record<string, unknown>): Promise<{ success: boolean; id?: string; error?: string }>;
  updateRole(id: string, data: Record<string, unknown>): Promise<{ success: boolean; error?: string }>;
  deleteRole(id: string): Promise<{ success: boolean; error?: string }>;
  getAuditLogs(filters?: object): Promise<{ success: boolean; data?: Record<string, unknown>[]; error?: string }>;
  // Мульти-пользователь (Phase 1/5): список активных сессий штата окна + выход из конкретной сессии.
  listSessions(): Promise<{ success: boolean; sessions?: SessionInfo[]; error?: string }>;
  switchUser(userId: string, password?: string): Promise<{ success: boolean; user?: ElectronAuthUser; permissions?: string[]; error?: string }>;
  revokeSession(targetToken: string): Promise<{ success: boolean; revoked?: boolean; error?: string }>;
  refreshSession(): Promise<{ success: boolean; user?: ElectronAuthUser; permissions?: string[]; error?: string }>;
}

interface ElectronAuthUser {
  id: string;
  companyId: string;
  username: string;
  role: string;
  roleId?: string;
  branchId?: string;
  email?: string;
  fullName?: string;
  phone?: string;
  photoUrl?: string;
  isActive: boolean;
}

declare global {
  interface Window {
    electronDB?: ElectronDB;
    electronAuth?: ElectronAuth;
  }
}

// Use window.electronDB exposed by preload script
// This avoids importing 'electron' directly which breaks browser builds
function getDB(): PreloadDB {
  if (typeof window !== 'undefined' && window.electronDB) {
    return window.electronDB;
  }
  throw new Error('electronDB not available');
}

// Typed RPC bridge — preferred path for new code. The renderer sends a
// structured payload and the main process composes the SQL. Each method
// returns the same normalized envelope as `_exec` so callers can use the
// existing `normalizeResult` helper.
type ElectronRpcSurface = NonNullable<Required<ElectronDB>['accounting']>
  & NonNullable<Required<ElectronDB>['inventory']>
  & NonNullable<Required<ElectronDB>['contacts']>
  & NonNullable<Required<ElectronDB>['crm']>
  & NonNullable<Required<ElectronDB>['manufacturing']>
  & NonNullable<Required<ElectronDB>['hr']>
  & NonNullable<Required<ElectronDB>['sales']>
  & NonNullable<Required<ElectronDB>['pos']>
  & NonNullable<Required<ElectronDB>['tax']>
  & NonNullable<Required<ElectronDB>['assets']>
  & NonNullable<Required<ElectronDB>['audit']>
  & NonNullable<Required<ElectronDB>['purchases']>
  & NonNullable<Required<ElectronDB>['core']>;

/**
 * Every typed-RPC response crosses this once, so a SQLSTATE extracted in the
 * main process is re-worded on all ~150 channels without touching a single
 * call site. ONLY failures are rewritten — a successful result keeps its rows
 * exactly as the caller expects, because the callers that want snake→camel
 * call normalizeResult themselves.
 */
function withFailureClassification(surface: Record<string, unknown>): ElectronRpcSurface {
  const out: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(surface)) {
    if (typeof fn !== 'function') {
      out[name] = fn;
      continue;
    }
    out[name] = async (...args: unknown[]) => {
      // apply(surface, …) — NOT a bare call: a surface method may use `this`
      // to reach its own helpers (e.g. the e2e bridge's `this._cid()`).
      // A detached call loses the receiver and throws "this._cid is not a
      // function" — the wrapper must be transparent.
      const result = await (fn as (...a: unknown[]) => Promise<unknown>).apply(surface, args);
      if (typeof result !== 'object' || result === null) return result;
      const failure = classifyPgFailure(result);
      if (!failure) return result;
      return { ...(result as Record<string, unknown>), error: pgFailureMessage(failure), errorCode: failure.code };
    };
  }
  return out as ElectronRpcSurface;
}

function getRPC(): ElectronRpcSurface {
  if (typeof window !== 'undefined' && window.electronDB) {
    const db = window.electronDB;
    const acc = db.accounting;
    const inv = db.inventory;
    const ctc = db.contacts;
    const crm = db.crm;
    const mfg = db.manufacturing;
    const hr = db.hr;
    const sales = db.sales;
    const pos = db.pos;
    const tax = db.tax;
    const assets = db.assets;
    const audit = db.audit;
    const purchases = db.purchases;
    const core = db.core;
    const valuation = db.valuation;
    if (!acc || !inv || !ctc || !crm || !mfg || !hr || !sales || !pos || !tax || !assets || !purchases || !audit || !core || !valuation) {
      throw new Error('electronDB typed RPC surface not available (accounting/inventory/contacts/crm/manufacturing/hr/sales/pos/tax/assets/purchases/audit/core/valuation)');
    }
    // Wrap each surface SEPARATELY and only then merge them.
    //
    // A surface method may use `this` to reach its own helpers (the e2e
    // bridge's `this._cid()`). Spreading the surfaces into one object first
    // replaces the receiver with the merged object, which does NOT carry
    // `_cid` — the call then dies with "this._cid is not a function".
    // Wrapping per surface keeps the original receiver intact.
    return {
      ...withFailureClassification(acc),
      ...withFailureClassification(inv),
      ...withFailureClassification(ctc),
      ...withFailureClassification(crm),
      ...withFailureClassification(mfg),
      ...withFailureClassification(hr),
      ...withFailureClassification(sales),
      ...withFailureClassification(pos),
      ...withFailureClassification(tax),
      ...withFailureClassification(assets),
      ...withFailureClassification(purchases),
      ...withFailureClassification(audit),
      ...withFailureClassification(core),
      ...withFailureClassification(valuation),
    } as ElectronRpcSurface;
  }
  throw new Error('electronDB not available');
}

// PostgreSQL numeric types are returned as strings by node-postgres.
// Auto-convert known numeric columns to actual JS numbers to avoid NaN / "ليس رقماً".
const NUMERIC_COLUMNS = new Set([
  'balance', 'debit', 'credit', 'total_amount', 'subtotal', 'vat_amount',
  'paid_amount', 'discount_amount', 'cost_price', 'sale_price', 'stock_qty',
  'min_stock_alert', 'unit_price', 'line_total', 'quantity', 'exchange_rate',
  'vat_rate', 'amount', 'base_salary', 'allowances', 'deductions', 'overtime',
  'net_salary', 'value', 'estimated_value', 'probability', 'duration',
  'estimated_cost', 'actual_cost', 'planned_cost', 'variance_cost', 'variance_qty',
  'unit_cost', 'actual_unit_cost', 'total_cost', 'stock_value', 'revenue', 'cost',
  'profit', 'avg_value', 'credit_limit', 'tax_rate', 'rate',
  'starting_number', 'current_number', 'increment_step', 'padding_length',
  'base_currency_amount', 'base_currency_paid', 'base_currency_line_total',
  'min_stock', 'max_stock', 'reorder_point', 'overtime_hours',
  'produced_quantity', 'planned_quantity', 'actual_quantity',
  'service_years', 'last_salary', 'eos_amount', 'days',
  'system_qty', 'actual_qty', 'difference',
]);

// A numeric literal as PostgreSQL renders it ('0', '1250.5000', '-3', '1e-7').
// Leading zeros are excluded on purpose: a code like '007' is text, not a number.
const NUMERIC_LITERAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * PostgreSQL numeric types are returned as strings by node-postgres.
 * Auto-convert known numeric columns to actual JS numbers to avoid NaN / "ليس رقماً".
 *
 * The list is keyed by column NAME, and one name can be numeric in one table
 * and text in another: `opportunities.value` is numeric, while `settings.value`
 * is TEXT. Blind `Number(val)` turned every text setting ('true', 'warn', a
 * warehouse uuid) into 0 on desktop PG, so the settings screens read their own
 * saved values back as 0 and the guardrails looked unsaved. Only real numeric
 * literals are converted now; any other text passes through untouched.
 */
export function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  if (!row || typeof row !== 'object') return row;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(row)) {
    if (val === null || val === undefined) {
      out[key] = val;
    } else if (NUMERIC_COLUMNS.has(key)) {
      if (typeof val === 'number') {
        out[key] = Number.isFinite(val) ? val : 0;
      } else if (typeof val === 'string' && NUMERIC_LITERAL.test(val.trim())) {
        const n = Number(val);
        out[key] = Number.isFinite(n) ? n : val;
      } else {
        out[key] = val;
      }
    } else {
      out[key] = val;
    }
  }
  return out;
}

function normalizeResult<T = unknown>(result: { success: boolean; rows?: Record<string, unknown>[]; error?: string; pgFailure?: unknown }): { success: boolean; rows?: T[]; error?: string; errorCode?: string } {
  // A typed-RPC / _exec failure that carries a SQLSTATE is re-worded here, at
  // the last place before the app sees it: main extracted the state (it is the
  // only holder of the real driver error) and the sentence comes from the same
  // table PGlite uses, so both environments report a violation identically.
  const failure = result.pgFailure ? classifyPgFailure(result) : null;
  if (failure) {
    return {
      success: false,
      error: pgFailureMessage(failure),
      errorCode: failure.code,
    };
  }
  if (result.success && result.rows) {
    return { ...result, rows: result.rows.map(normalizeRow) as unknown as T[] };
  }
  return result as { success: boolean; rows?: T[]; error?: string };
}

/** Convert SQLite-style ? placeholders to PostgreSQL $1, $2... */
function convertPlaceholders(sql: string): string {
  let i = 1;
  return sql.replace(/\?/g, () => `$${i++}`);
}
// ensure-rebuild: v2

/**
 * Electron IPC Adapter (PostgreSQL via main process)
 * Used when running in Electron with PostgreSQL available
 */
export const electronPgAdapter: DbAdapter = {
  async ping() {
    return getDB().ping();
  },

  async query(sql, params) {
    const pgSql = convertPlaceholders(sql);
    const raw = await getDB()._exec(pgSql, params);
    return normalizeResult(raw);
  },

  async transaction(queries) {
    const pgQueries = queries.map(q => ({
      sql: convertPlaceholders(q.sql),
      params: q.params,
    }));
    const raw = await getDB()._execBatch(pgQueries);
    return normalizeResult(raw);
  },

  async getCompany() {
    // Typed RPC (Phase 4 slice 3) — the main process derives the company id
    // from the authenticated session, closing the cross-tenant read of the
    // legacy `SELECT * FROM companies LIMIT 1`.
    //
    // The auth failure is PRESERVED, never folded into 'No company found':
    // after a reload/DB-switch there is often no session yet, and the boot
    // layer must tell "populated database, go log in" apart from "empty
    // database, start onboarding" (the old fold sent every logged-out boot
    // into the wizard). The sessionless hasCompany probe answers exactly
    // that question.
    const raw = await getRPC().getCompany({});
    const result = normalizeResult(raw);
    if (result.success && result.rows && result.rows.length > 0) {
      return { success: true, data: result.rows[0] };
    }
    const rawError = !result.success
      ? String((result as { error?: unknown }).error || '')
      : '';
    if (/authentication required/i.test(rawError)) {
      try {
        const probe = await getDB().hasCompany?.();
        if (probe && probe.success && probe.exists) {
          return { success: false, error: 'Authentication required' };
        }
      } catch {
        /* probe unavailable — fall through to the legacy mapping below */
      }
    }
    return { success: false, error: 'No company found' };
  },

  async updateCompany(data) {
    // Typed RPC (Phase 4 slice 3) — the main process scopes the UPDATE to
    // the authenticated session's company and derives `updated_by` from
    // the session. The renderer cannot touch another company's row.
    if (!data?.name) return { success: false, error: 'name required' };
    const result = await getRPC().updateCompany({
      name: data.name,
      nameEn: data.nameEn,
      currency: data.currency,
      taxNumber: data.taxNumber,
      address: data.address,
      phone: data.phone,
      email: data.email,
      logoUrl: data.logoUrl,
      dateFormat: data.dateFormat,
      decimalPlaces: data.decimalPlaces,
      calendar: data.calendar,
      fiscalYearStart: data.fiscalYearStart,
    });
    return result.success ? { success: true } : { success: false, error: result.error };
  },

  async getAccounts(_companyId) {
    // Typed RPC: the company comes from the session, so the caller's
    // companyId is no longer forwarded — naming a different company is
    // impossible rather than merely rejected.
    const result = await getRPC().getAccounts({});
    return { success: result.success, data: result.rows, error: result.error };
  },

  async getLedger(payload) {
    const result = await getRPC().getLedger(payload);
    return { success: result.success, rows: result.rows, error: result.error };
  },

  async createAccount(data) {
    const result = await getRPC().createAccount({
      companyId: data.companyId,
      code: data.code,
      nameAr: data.nameAr,
      nameEn: data.nameEn,
      parentId: data.parentId,
      type: data.type,
      nature: data.nature,
      isGroup: data.isGroup,
      balance: data.balance,
      isActive: data.isActive,
    });
    if (result.success && result.rows?.length && result.rows[0]) {
      return { success: true, id: String(result.rows[0].id) };
    }
    return { success: false, error: result.error };
  },

  async getTransactions(companyId) {
    // Typed RPC returns transactions with entries already embedded via
    // json_agg, so the renderer no longer needs a second round-trip.
    const result = await getRPC().getTransactions({ companyId, includeDeleted: false });
    if (!result.success) return { success: false, error: result.error };
    const transactions = (normalizeResult<Record<string, unknown>>(result).rows || []) as Record<string, unknown>[];
    if (transactions.length === 0) return { success: true, data: [] };

    for (const tx of transactions) {
      const rawEntries = Array.isArray(tx.entries) ? (tx.entries as Record<string, unknown>[]) : [];
      tx.entries = rawEntries.map((row) => ({
        id: row.id,
        transactionId: row.transaction_id || row.transactionId,
        accountId: row.account_id || row.accountId,
        account: row.account_name ? {
          id: row.account_id || row.accountId,
          nameAr: row.account_name || row.accountName,
          code: row.account_code || row.accountCode,
        } : undefined,
        debit: Number(row.debit) || 0,
        credit: Number(row.credit) || 0,
        memo: row.memo,
      }));
    }

    return { success: true, data: transactions };
  },

  async createTransaction(data) {
    // Typed RPC composes the CTE + VALUES in the main process so the
    // renderer only sends structured data.
    const result = await getRPC().createTransaction({
      data: {
        companyId: data.companyId,
        date: data.date,
        reference: data.reference,
        description: data.description,
        totalAmount: data.totalAmount,
        status: data.status,
        sourceType: data.sourceType ?? null,
        sourceId: data.sourceId ?? null,
        entries: data.entries || [],
      },
    });
    if (result.success && result.rows?.[0]) {
      return { success: true, id: String((result.rows[0] as { transaction_id: unknown }).transaction_id) };
    }
    return { success: false, error: result.error || 'Failed to create transaction' };
  },

  async getProducts(companyId) {
    // Typed RPC (Phase 4 slice 2): main process composes the SQL with
    // json_agg for category_ids so the renderer doesn't need a second
    // round-trip to fetch the m2m mapping.
    const result = await getRPC().getProducts({ companyId });
    if (!result.success) {
      return { success: false, error: result.error };
    }
    const rows = (result.rows || []).map((r: Record<string, unknown>) => ({
      ...r,
      categoryIds: Array.isArray(r.category_ids) ? r.category_ids : [],
    }));
    return { success: true, data: rows };
  },

  async createProduct(data) {
    const result = await getRPC().createProduct({
      companyId: data.companyId,
      code: data.code,
      nameAr: data.nameAr,
      nameEn: data.nameEn,
      barcode: data.barcode,
      sku: data.sku,
      unit: data.unit,
      categoryId: data.categoryId,
      productTypeId: data.productTypeId,
      costPrice: data.costPrice,
      salePrice: data.salePrice,
      isActive: data.isActive,
      createdBy: data.createdBy,
      updatedBy: data.updatedBy,
      image: data.image ?? null,
      minStock: data.minStock ?? null,
      maxStock: data.maxStock ?? null,
      reorderPoint: data.reorderPoint ?? null,
      standardCost: data.standardCost ?? null,
    });
    if (result.success && result.rows?.length && result.rows[0]) {
      const productId = String(result.rows[0].id);
      // Fan out the m2m category rows via a second typed channel. Its result was
      // previously DISCARDED, so a rejected fan-out (bad id, permission) left
      // the product with no categories and the caller reporting plain success.
      let warning: string | undefined;
      if (Array.isArray(data.categoryIds) && data.categoryIds.length > 0) {
        const cats = await getRPC().createProductCategories({
          productId,
          categoryIds: data.categoryIds,
        });
        if (!cats.success) {
          warning = `تم إنشاء المنتج لكن ربط التصنيفات فشل: ${cats.error || 'سبب غير معروف'}`;
        }
      }
      return warning ? { success: true, id: productId, warning } : { success: true, id: productId };
    }
    return { success: false, error: result.error };
  },

  async getContacts(companyId, type) {
    // customers and suppliers live in separate tables — the renderer
    // chooses which typed channel to call based on `type`.
    const rpc = getRPC();
    const result = (!type || type === 'customer')
      ? await rpc.getCustomers({ companyId })
      : await rpc.getSuppliers({ companyId });
    return { success: result.success, data: result.rows, error: result.error };
  },

  async createContact(data) {
    const rpc = getRPC();
    const result = data.type === 'supplier'
      ? await rpc.createSupplier({
          companyId: data.companyId,
          code: data.code,
          name: data.name,
          phone: data.phone,
          email: data.email,
          address: data.address,
          taxNumber: data.taxNumber,
          balance: data.balance,
        })
      : await rpc.createCustomer({
          companyId: data.companyId,
          code: data.code,
          name: data.name,
          phone: data.phone,
          email: data.email,
          address: data.address,
          taxNumber: data.taxNumber,
          balance: data.balance,
        });
    return result.success && result.rows?.length && result.rows[0]
      ? { success: true, id: String(result.rows[0].id) }
      : { success: false, error: result.error };
  },

  // Onboarding / Seeding — delegate to Electron preload bridge
  async updateConfig(config) {
    if (typeof window !== 'undefined' && window.electronDB?.updateConfig) {
      return await window.electronDB.updateConfig(config);
    }
    return { success: false, error: 'electronDB not available' };
  },

  async clearAll(payload) {
    if (typeof window !== 'undefined' && window.electronDB?.clearAll) {
      return await window.electronDB.clearAll(payload);
    }
    return { success: false, error: 'electronDB not available' };
  },

  async seedDefault(adminPassword, company?: CompanySeedProfile) {
    if (typeof window !== 'undefined' && window.electronDB?.seedDefault) {
      return await window.electronDB.seedDefault(adminPassword, company);
    }
    return { success: false, error: 'electronDB not available' };
  },

  async seedDemo(adminPassword, company?: CompanySeedProfile) {
    if (typeof window !== 'undefined' && window.electronDB?.seedDemo) {
      return await window.electronDB.seedDemo(adminPassword, company);
    }
    return { success: false, error: 'electronDB not available' };
  },
};

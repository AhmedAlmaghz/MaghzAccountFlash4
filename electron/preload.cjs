const { contextBridge, ipcRenderer } = require('electron');

// Kept in the isolated preload world; the renderer never receives this token.
// It ALSO lives in sessionStorage so it survives renderer reloads — the
// closure alone dies on every reload, which is exactly when the app needs
// the session most (boot-time getCompany landed in onboarding instead of
// login because the token was gone). sessionStorage dies with the window,
// matching the web relay JWT posture (maghzaccount-relay-token); the main
// process still enforces sliding + absolute TTL, so a stored token is dead
// weight past expiry.
const SESSION_STORAGE_KEY = 'maghz-session-token';
let sessionToken = null;
try {
  sessionToken = sessionStorage.getItem(SESSION_STORAGE_KEY);
} catch {
  /* storage unavailable — memory-only, same as before */
}
function persistSessionToken(token) {
  sessionToken = token || null;
  try {
    if (token) sessionStorage.setItem(SESSION_STORAGE_KEY, token);
    else sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

contextBridge.exposeInMainWorld('electronAuth', {
  login: async (credentials) => {
    const result = await ipcRenderer.invoke('auth:login', credentials);
    if (result?.success && result.sessionToken) {
      persistSessionToken(result.sessionToken);
      delete result.sessionToken;
    }
    return result;
  },
  getSession: () => ipcRenderer.invoke('auth:get-session', { sessionToken }),
  logout: async () => {
    const result = await ipcRenderer.invoke('auth:logout', { sessionToken });
    persistSessionToken(null);
    return result;
  },
  listUsers: () => ipcRenderer.invoke('auth:list-users', { sessionToken }),
  getUserById: (id) => ipcRenderer.invoke('auth:get-user-by-id', { sessionToken, id }),
  createUser: (data) => ipcRenderer.invoke('auth:create-user', { sessionToken, data }),
  updateUser: (id, data) => ipcRenderer.invoke('auth:update-user', { sessionToken, id, data }),
  resetPassword: (id, password) => ipcRenderer.invoke('auth:reset-password', { sessionToken, id, password }),
  updateProfile: (data) => ipcRenderer.invoke('auth:update-profile', { sessionToken, data }),
  changePassword: (currentPassword, newPassword) => ipcRenderer.invoke('auth:change-password', { sessionToken, currentPassword, newPassword }),
  deleteUser: (id) => ipcRenderer.invoke('auth:delete-user', { sessionToken, id }),
  // Multi-user session management
  listSessions: () => ipcRenderer.invoke('auth:list-sessions', { sessionToken }),
  switchUser: async (userId, password) => {
    const result = await ipcRenderer.invoke('auth:switch-user', { sessionToken, userId, password });
    if (result?.success && result.sessionToken) {
      persistSessionToken(result.sessionToken);
      sessionToken = result.sessionToken;
      delete result.sessionToken;
    }
    return result;
  },
  revokeSession: (targetToken) => ipcRenderer.invoke('auth:revoke-session', { sessionToken, targetToken }),
  refreshSession: () => ipcRenderer.invoke('auth:refresh-session', { sessionToken }),
  listRoles: () => ipcRenderer.invoke('auth:list-roles', { sessionToken }),
  createRole: (data) => ipcRenderer.invoke('auth:create-role', { sessionToken, data }),
  updateRole: (id, data) => ipcRenderer.invoke('auth:update-role', { sessionToken, id, data }),
  deleteRole: (id) => ipcRenderer.invoke('auth:delete-role', { sessionToken, id }),
  getAuditLogs: (filters) => ipcRenderer.invoke('auth:get-audit-logs', { sessionToken, filters }),
});

// ─── Secure PostgreSQL Interface (Business-Safe Operations Only) ─────────────
// Typed RPC is the preferred surface. The legacy _exec methods remain only
// for adapters not yet migrated and are guarded in the main process.
contextBridge.exposeInMainWorld('electronDB', {
  ping: () => ipcRenderer.invoke('db:ping'),
  probeServer: () => ipcRenderer.invoke('db:probe-server'),
  // Sessionless company-existence probe. Without it the boot layer folds a
  // "populated database, no session yet" boot into "No company found" and
  // opens the onboarding wizard — which re-seeds — instead of the login page.
  hasCompany: () => ipcRenderer.invoke('db:has-company'),
  hasUsers: () => ipcRenderer.invoke('db:has-users'),
  printToPdf: (payload) => ipcRenderer.invoke('db:print-to-pdf', payload),
  testConnection: (config) => ipcRenderer.invoke('db:test-connection', { ...(config || {}), sessionToken }),
  updateConfig: (config) => ipcRenderer.invoke('db:update-config', { ...(config || {}), sessionToken }),
  seedDefault: (adminPassword, company) => ipcRenderer.invoke('db:seed-default', { sessionToken, adminPassword, company }),
  seedDemo: (adminPassword, company) => ipcRenderer.invoke('db:seed-demo', { sessionToken, adminPassword, company }),
  clearAll: (payload) => ipcRenderer.invoke('db:clear-all', { ...(payload || {}), sessionToken }),
  getDbInfo: () => ipcRenderer.invoke('db:info'),
  backupCompany: () => ipcRenderer.invoke('db:backup-company', { sessionToken }),
  restoreCompany: (payload) => ipcRenderer.invoke('db:restore-company', { ...(payload || {}), sessionToken }),

  // Google Drive backup target — OAuth tokens never enter the renderer;
  // the main process owns the loopback PKCE flow and the encrypted vault.
  googleDrive: {
    status: (payload) => ipcRenderer.invoke('drive:status', { ...(payload || {}), sessionToken }),
    connect: (payload) => ipcRenderer.invoke('drive:connect', { ...(payload || {}), sessionToken }),
    disconnect: () => ipcRenderer.invoke('drive:disconnect', { sessionToken }),
    listBackups: () => ipcRenderer.invoke('drive:list', { sessionToken }),
    uploadBackup: (payload) => ipcRenderer.invoke('drive:upload', { ...(payload || {}), sessionToken }),
    downloadBackup: (payload) => ipcRenderer.invoke('drive:download', { ...(payload || {}), sessionToken }),
    deleteBackup: (payload) => ipcRenderer.invoke('drive:delete', { ...(payload || {}), sessionToken }),
  },

  // Saved remote connections (universal DATABASE_URL vault). Secrets stay
  // encrypted in the main process — only metadata crosses this bridge.
  connections: {
    list: () => ipcRenderer.invoke('db:connections-list', { sessionToken }),
    save: (payload) => ipcRenderer.invoke('db:connections-save', { ...payload, sessionToken }),
    remove: (payload) => ipcRenderer.invoke('db:connections-remove', { ...payload, sessionToken }),
    setActive: (payload) => ipcRenderer.invoke('db:connections-set-active', { ...payload, sessionToken }),
    test: (payload) => ipcRenderer.invoke('db:test-connection', { ...payload, sessionToken }),
  },
  
  // Internal use only - NOT for direct renderer access
  // These methods are used by the adapter layer which implements business logic
  _exec: (sql, params = []) => ipcRenderer.invoke('db:internal-query', { sql, params, sessionToken }),
  _execBatch: (queries) => ipcRenderer.invoke('db:internal-transaction', { queries, sessionToken }),

  // ── Typed RPC surface (Phase 4) ─────────────────────────────────────
  // Preferred over `_exec`. The renderer sends structured payloads — the
  // main process composes and authorizes the SQL. Each method is bound
  // to a fixed SQL statement and reuses the same auth/RBAC surface.
  reports: {
    getDashboardData: (payload) => ipcRenderer.invoke('db:rpc:reports.getDashboardData', { ...payload, sessionToken }),
    getProfitAnalysis: (payload) => ipcRenderer.invoke('db:rpc:reports.getProfitAnalysis', { ...payload, sessionToken }),
  },
  analytics: {
    execute: (payload) => ipcRenderer.invoke('db:rpc:analytics.execute', { ...payload, sessionToken }),
  },
  valuation: {
    getMethod: (payload) => ipcRenderer.invoke('db:rpc:valuation.getMethod', { ...payload, sessionToken }),
    setMethod: (payload) => ipcRenderer.invoke('db:rpc:valuation.setMethod', { ...payload, sessionToken }),
    getProductCosts: (payload) => ipcRenderer.invoke('db:rpc:valuation.getProductCosts', { ...payload, sessionToken }),
    getOldestLayerCosts: (payload) => ipcRenderer.invoke('db:rpc:valuation.getOldestLayerCosts', { ...payload, sessionToken }),
    getOpenLayers: (payload) => ipcRenderer.invoke('db:rpc:valuation.getOpenLayers', { ...payload, sessionToken }),
    getFirstWarehouse: (payload) => ipcRenderer.invoke('db:rpc:valuation.getFirstWarehouse', { ...payload, sessionToken }),
    getRichestWarehouse: (payload) => ipcRenderer.invoke('db:rpc:valuation.getRichestWarehouse', { ...payload, sessionToken }),
    getStockBalances: (payload) => ipcRenderer.invoke('db:rpc:valuation.getStockBalances', { ...payload, sessionToken }),
    ensureOpeningLayers: (payload) => ipcRenderer.invoke('db:rpc:valuation.ensureOpeningLayers', { ...payload, sessionToken }),
  },
  accounting: {
    getAccounts: (payload) => ipcRenderer.invoke('db:rpc:accounting.getAccounts', { ...payload, sessionToken }),
    searchAccounts: (payload) => ipcRenderer.invoke('db:rpc:accounting.searchAccounts', { ...payload, sessionToken }),
    createAccount: (payload) => ipcRenderer.invoke('db:rpc:accounting.createAccount', { ...payload, sessionToken }),
    getLedger: (payload) => ipcRenderer.invoke('db:rpc:accounting.getLedger', { ...payload, sessionToken }),
    getTransactions: (payload) => ipcRenderer.invoke('db:rpc:accounting.getTransactions', { ...payload, sessionToken }),
    postTransaction: (payload) => ipcRenderer.invoke('db:rpc:accounting.postTransaction', { ...payload, sessionToken }),
    createTransaction: (payload) => ipcRenderer.invoke('db:rpc:accounting.createTransaction', { ...payload, sessionToken }),
    getAccountById: (payload) => ipcRenderer.invoke('db:rpc:accounting.getAccountById', { ...payload, sessionToken }),
    updateAccount: (payload) => ipcRenderer.invoke('db:rpc:accounting.updateAccount', { ...payload, sessionToken }),
    deleteAccount: (payload) => ipcRenderer.invoke('db:rpc:accounting.deleteAccount', { ...payload, sessionToken }),
    getTransactionById: (payload) => ipcRenderer.invoke('db:rpc:accounting.getTransactionById', { ...payload, sessionToken }),
    getTransactionsPaginated: (payload) => ipcRenderer.invoke('db:rpc:accounting.getTransactionsPaginated', { ...payload, sessionToken }),
    getReceiptVouchersPaginated: (payload) => ipcRenderer.invoke('db:rpc:accounting.getReceiptVouchersPaginated', { ...payload, sessionToken }),
    getPaymentVouchersPaginated: (payload) => ipcRenderer.invoke('db:rpc:accounting.getPaymentVouchersPaginated', { ...payload, sessionToken }),
    deleteReceiptVoucher: (payload) => ipcRenderer.invoke('db:rpc:accounting.deleteReceiptVoucher', { ...payload, sessionToken }),
    deletePaymentVoucher: (payload) => ipcRenderer.invoke('db:rpc:accounting.deletePaymentVoucher', { ...payload, sessionToken }),
    receiptVoucherCurrent: (payload) => ipcRenderer.invoke('db:rpc:accounting.receiptVoucherCurrent', { ...payload, sessionToken }),
    paymentVoucherCurrent: (payload) => ipcRenderer.invoke('db:rpc:accounting.paymentVoucherCurrent', { ...payload, sessionToken }),
    updateReceiptVoucher: (payload) => ipcRenderer.invoke('db:rpc:accounting.updateReceiptVoucher', { ...payload, sessionToken }),
    updatePaymentVoucher: (payload) => ipcRenderer.invoke('db:rpc:accounting.updatePaymentVoucher', { ...payload, sessionToken }),
    deleteTransaction: (payload) => ipcRenderer.invoke('db:rpc:accounting.deleteTransaction', { ...payload, sessionToken }),
    updateTransaction: (payload) => ipcRenderer.invoke('db:rpc:accounting.updateTransaction', { ...payload, sessionToken }),
    getCashFlowAggregates: (payload) => ipcRenderer.invoke('db:rpc:accounting.getCashFlowAggregates', { ...payload, sessionToken }),
    applyPaymentToInvoice: (payload) => ipcRenderer.invoke('db:rpc:accounting.applyPaymentToInvoice', { ...payload, sessionToken }),
    getTransactionsOwned: (payload) => ipcRenderer.invoke('db:rpc:accounting.getTransactionsOwned', { ...payload, sessionToken }),
    getReceiptVoucherByIdempotencyKey: (payload) => ipcRenderer.invoke('db:rpc:accounting.getReceiptVoucherByIdempotencyKey', { ...payload, sessionToken }),
    createReceiptVoucher: (payload) => ipcRenderer.invoke('db:rpc:accounting.createReceiptVoucher', { ...payload, sessionToken }),
    getPaymentVoucherByIdempotencyKey: (payload) => ipcRenderer.invoke('db:rpc:accounting.getPaymentVoucherByIdempotencyKey', { ...payload, sessionToken }),
    createPaymentVoucher: (payload) => ipcRenderer.invoke('db:rpc:accounting.createPaymentVoucher', { ...payload, sessionToken }),
    voucherById: (payload) => ipcRenderer.invoke('db:rpc:accounting.voucherById', { ...payload, sessionToken }),
    invoiceForVoucherApplication: (payload) => ipcRenderer.invoke('db:rpc:accounting.invoiceForVoucherApplication', { ...payload, sessionToken }),
    revalCurrencies: (payload = {}) => ipcRenderer.invoke('db:rpc:accounting.revalCurrencies', { ...payload, sessionToken }),
    revalOpenInvoices: (payload) => ipcRenderer.invoke('db:rpc:accounting.revalOpenInvoices', { ...payload, sessionToken }),
    getReceiptVouchers: (payload) => ipcRenderer.invoke('db:rpc:accounting.getReceiptVouchers', { ...payload, sessionToken }),
    getPaymentVouchers: (payload) => ipcRenderer.invoke('db:rpc:accounting.getPaymentVouchers', { ...payload, sessionToken }),
    getSalesInvoiceForPosting: (payload) => ipcRenderer.invoke('db:rpc:accounting.getSalesInvoiceForPosting', { ...payload, sessionToken }),
    getSalesReturnForPosting: (payload) => ipcRenderer.invoke('db:rpc:accounting.getSalesReturnForPosting', { ...payload, sessionToken }),
    getPurchaseInvoiceForPosting: (payload) => ipcRenderer.invoke('db:rpc:accounting.getPurchaseInvoiceForPosting', { ...payload, sessionToken }),
    getPurchaseReturnForPosting: (payload) => ipcRenderer.invoke('db:rpc:accounting.getPurchaseReturnForPosting', { ...payload, sessionToken }),
    closeChecklistCore: (payload) => ipcRenderer.invoke('db:rpc:accounting.closeChecklistCore', { ...payload, sessionToken }),
    closeChecklistAssets: (payload) => ipcRenderer.invoke('db:rpc:accounting.closeChecklistAssets', { ...payload, sessionToken }),
    fiscalYearStart: (payload = {}) => ipcRenderer.invoke('db:rpc:accounting.fiscalYearStart', { ...payload, sessionToken }),
    coveringPeriods: (payload) => ipcRenderer.invoke('db:rpc:accounting.coveringPeriods', { ...payload, sessionToken }),
    periodList: (payload = {}) => ipcRenderer.invoke('db:rpc:accounting.periodList', { ...payload, sessionToken }),
    closePreviewRows: (payload) => ipcRenderer.invoke('db:rpc:accounting.closePreviewRows', { ...payload, sessionToken }),
    periodGuard: (payload) => ipcRenderer.invoke('db:rpc:accounting.periodGuard', { ...payload, sessionToken }),
    periodGuardByEnd: (payload) => ipcRenderer.invoke('db:rpc:accounting.periodGuardByEnd', { ...payload, sessionToken }),
    periodUpsert: (payload) => ipcRenderer.invoke('db:rpc:accounting.periodUpsert', { ...payload, sessionToken }),
    periodById: (payload) => ipcRenderer.invoke('db:rpc:accounting.periodById', { ...payload, sessionToken }),
    setPeriodStatus: (payload) => ipcRenderer.invoke('db:rpc:accounting.setPeriodStatus', { ...payload, sessionToken }),
    reopenPeriodStatus: (payload) => ipcRenderer.invoke('db:rpc:accounting.reopenPeriodStatus', { ...payload, sessionToken }),
    txByReference: (payload) => ipcRenderer.invoke('db:rpc:accounting.txByReference', { ...payload, sessionToken }),
    getVoucherById: (payload) => ipcRenderer.invoke('db:rpc:accounting.getVoucherById', { ...payload, sessionToken }),
    getLegsByReference: (payload) => ipcRenderer.invoke('db:rpc:accounting.getLegsByReference', { ...payload, sessionToken }),
    clsLegs: (payload) => ipcRenderer.invoke('db:rpc:accounting.clsLegs', { ...payload, sessionToken }),
    clsRefs: (payload) => ipcRenderer.invoke('db:rpc:accounting.clsRefs', { ...payload, sessionToken }),
    annualPeriodStatus: (payload) => ipcRenderer.invoke('db:rpc:accounting.annualPeriodStatus', { ...payload, sessionToken }),
    closedAnnualPeriodId: (payload) => ipcRenderer.invoke('db:rpc:accounting.closedAnnualPeriodId', { ...payload, sessionToken }),
  },
  inventory: {
    getProducts: (payload) => ipcRenderer.invoke('db:rpc:inventory.getProducts', { ...payload, sessionToken }),
    createProduct: (payload) => ipcRenderer.invoke('db:rpc:inventory.createProduct', { ...payload, sessionToken }),
    getWarehouses: (payload) => ipcRenderer.invoke('db:rpc:inventory.getWarehouses', { ...payload, sessionToken }),
    getStock: (payload) => ipcRenderer.invoke('db:rpc:inventory.getStock', { ...payload, sessionToken }),
    getStockDetailed: (payload) => ipcRenderer.invoke('db:rpc:inventory.getStockDetailed', { ...payload, sessionToken }),
    getStockTransfers: (payload) => ipcRenderer.invoke('db:rpc:inventory.getStockTransfers', { ...payload, sessionToken }),
    getInventoryTransactions: (payload) => ipcRenderer.invoke('db:rpc:inventory.getInventoryTransactions', { ...payload, sessionToken }),
    getStockAdjustments: (payload) => ipcRenderer.invoke('db:rpc:inventory.getStockAdjustments', { ...payload, sessionToken }),
    getCategories: (payload) => ipcRenderer.invoke('db:rpc:inventory.getCategories', { ...payload, sessionToken }),
    deleteWarehouse: (payload) => ipcRenderer.invoke('db:rpc:inventory.deleteWarehouse', { ...payload, sessionToken }),
    deleteStockTransfer: (payload) => ipcRenderer.invoke('db:rpc:inventory.deleteStockTransfer', { ...payload, sessionToken }),
    deleteInventoryTransaction: (payload) => ipcRenderer.invoke('db:rpc:inventory.deleteInventoryTransaction', { ...payload, sessionToken }),
    deleteStockAdjustment: (payload) => ipcRenderer.invoke('db:rpc:inventory.deleteStockAdjustment', { ...payload, sessionToken }),
    approveStockAdjustment: (payload) => ipcRenderer.invoke('db:rpc:inventory.approveStockAdjustment', { ...payload, sessionToken }),
    updateWarehouse: (payload) => ipcRenderer.invoke('db:rpc:inventory.updateWarehouse', { ...payload, sessionToken }),
    updateStockAdjustment: (payload) => ipcRenderer.invoke('db:rpc:inventory.updateStockAdjustment', { ...payload, sessionToken }),
    deleteProductCategory: (payload) => ipcRenderer.invoke('db:rpc:inventory.deleteProductCategory', { ...payload, sessionToken }),
    getProductsPaginated: (payload) => ipcRenderer.invoke('db:rpc:inventory.getProductsPaginated', { ...payload, sessionToken }),
    getProductsForSelect: (payload) => ipcRenderer.invoke('db:rpc:inventory.getProductsForSelect', { ...payload, sessionToken }),
    setProductStandardCost: (payload) => ipcRenderer.invoke('db:rpc:inventory.setProductStandardCost', { ...payload, sessionToken }),
    createWarehouse: (payload) => ipcRenderer.invoke('db:rpc:inventory.createWarehouse', { ...payload, sessionToken }),
    getProductStock: (payload) => ipcRenderer.invoke('db:rpc:inventory.getProductStock', { ...payload, sessionToken }),
    createProductCategory: (payload) => ipcRenderer.invoke('db:rpc:inventory.createProductCategory', { ...payload, sessionToken }),
    updateProductCategory: (payload) => ipcRenderer.invoke('db:rpc:inventory.updateProductCategory', { ...payload, sessionToken }),
    getInventoryKpisAggregates: (payload) => ipcRenderer.invoke('db:rpc:inventory.getInventoryKpisAggregates', { ...payload, sessionToken }),
    getStockTransferLines: (payload) => ipcRenderer.invoke('db:rpc:inventory.getStockTransferLines', { ...payload, sessionToken }),
    createStockTransfer: (payload) => ipcRenderer.invoke('db:rpc:inventory.createStockTransfer', { ...payload, sessionToken }),
    completeStockTransfer: (payload) => ipcRenderer.invoke('db:rpc:inventory.completeStockTransfer', { ...payload, sessionToken }),
    getStockAdjustmentForPosting: (payload) => ipcRenderer.invoke('db:rpc:inventory.getStockAdjustmentForPosting', { ...payload, sessionToken }),
    getStockAdjustmentLinesForPosting: (payload) => ipcRenderer.invoke('db:rpc:inventory.getStockAdjustmentLinesForPosting', { ...payload, sessionToken }),
    updateProduct: (payload) => ipcRenderer.invoke('db:rpc:inventory.updateProduct', { ...payload, sessionToken }),
    createInventoryTransaction: (payload) => ipcRenderer.invoke('db:rpc:inventory.createInventoryTransaction', { ...payload, sessionToken }),
    createInventoryTransactions: (payload) => ipcRenderer.invoke('db:rpc:inventory.createInventoryTransactions', { ...payload, sessionToken }),
    createStockAdjustment: (payload) => ipcRenderer.invoke('db:rpc:inventory.createStockAdjustment', { ...payload, sessionToken }),
    getInventoryTransactionsPaginated: (payload) => ipcRenderer.invoke('db:rpc:inventory.getInventoryTransactionsPaginated', { ...payload, sessionToken }),
    getStockTransfersPaginated: (payload) => ipcRenderer.invoke('db:rpc:inventory.getStockTransfersPaginated', { ...payload, sessionToken }),
    getStockAdjustmentsPaginated: (payload) => ipcRenderer.invoke('db:rpc:inventory.getStockAdjustmentsPaginated', { ...payload, sessionToken }),
    createProductCategories: (payload) => ipcRenderer.invoke('db:rpc:inventory.createProductCategories', { ...payload, sessionToken }),
    getProductUnits: (payload) => ipcRenderer.invoke('db:rpc:inventory.getProductUnits', { ...payload, sessionToken }),
    ensureBaseProductUnit: (payload) => ipcRenderer.invoke('db:rpc:inventory.ensureBaseProductUnit', { ...payload, sessionToken }),
    createProductUnit: (payload) => ipcRenderer.invoke('db:rpc:inventory.createProductUnit', { ...payload, sessionToken }),
    updateProductUnit: (payload) => ipcRenderer.invoke('db:rpc:inventory.updateProductUnit', { ...payload, sessionToken }),
    deleteProductUnit: (payload) => ipcRenderer.invoke('db:rpc:inventory.deleteProductUnit', { ...payload, sessionToken }),
  },
  contacts: {
    getCustomers: (payload) => ipcRenderer.invoke('db:rpc:contacts.getCustomers', { ...payload, sessionToken }),
    getSuppliers: (payload) => ipcRenderer.invoke('db:rpc:contacts.getSuppliers', { ...payload, sessionToken }),
    createCustomer: (payload) => ipcRenderer.invoke('db:rpc:contacts.createCustomer', { ...payload, sessionToken }),
    createSupplier: (payload) => ipcRenderer.invoke('db:rpc:contacts.createSupplier', { ...payload, sessionToken }),
  },
  // Phase 4 slice 7 — CRM typed RPC. Session-derived companyId; the
  // renderer payload carries only the editable fields + filters.
  crm: {
    getLeads: (payload) => ipcRenderer.invoke('db:rpc:crm.getLeads', { ...payload, sessionToken }),
    getLeadConversionStats: (payload) => ipcRenderer.invoke('db:rpc:crm.getLeadConversionStats', { ...payload, sessionToken }),
    getPipelineStats: (payload) => ipcRenderer.invoke('db:rpc:crm.getPipelineStats', { ...payload, sessionToken }),
    getCrmDashboardKpis: (payload) => ipcRenderer.invoke('db:rpc:crm.getCrmDashboardKpis', { ...payload, sessionToken }),
    getOpportunityStageBreakdown: (payload) => ipcRenderer.invoke('db:rpc:crm.getOpportunityStageBreakdown', { ...payload, sessionToken }),
    getLeadKpis: (payload) => ipcRenderer.invoke('db:rpc:crm.getLeadKpis', { ...payload, sessionToken }),
    getOpportunityKpis: (payload) => ipcRenderer.invoke('db:rpc:crm.getOpportunityKpis', { ...payload, sessionToken }),
    getTaskKpis: (payload) => ipcRenderer.invoke('db:rpc:crm.getTaskKpis', { ...payload, sessionToken }),
    getActivityKpis: (payload) => ipcRenderer.invoke('db:rpc:crm.getActivityKpis', { ...payload, sessionToken }),
    findExactLeadDuplicate: (payload) => ipcRenderer.invoke('db:rpc:crm.findExactLeadDuplicate', { ...payload, sessionToken }),
    getLeadsPaginated: (payload) => ipcRenderer.invoke('db:rpc:crm.getLeadsPaginated', { ...payload, sessionToken }),
    getLeadById: (payload) => ipcRenderer.invoke('db:rpc:crm.getLeadById', { ...payload, sessionToken }),
    createLead: (payload) => ipcRenderer.invoke('db:rpc:crm.createLead', { ...payload, sessionToken }),
    updateLead: (payload) => ipcRenderer.invoke('db:rpc:crm.updateLead', { ...payload, sessionToken }),
    deleteLead: (payload) => ipcRenderer.invoke('db:rpc:crm.deleteLead', { ...payload, sessionToken }),
    convertLeadToCustomer: (payload) => ipcRenderer.invoke('db:rpc:crm.convertLeadToCustomer', { ...payload, sessionToken }),
    getOpportunities: (payload) => ipcRenderer.invoke('db:rpc:crm.getOpportunities', { ...payload, sessionToken }),
    getOpportunityById: (payload) => ipcRenderer.invoke('db:rpc:crm.getOpportunityById', { ...payload, sessionToken }),
    getOpportunitiesPaginated: (payload) => ipcRenderer.invoke('db:rpc:crm.getOpportunitiesPaginated', { ...payload, sessionToken }),
    createOpportunity: (payload) => ipcRenderer.invoke('db:rpc:crm.createOpportunity', { ...payload, sessionToken }),
    updateOpportunity: (payload) => ipcRenderer.invoke('db:rpc:crm.updateOpportunity', { ...payload, sessionToken }),
    deleteOpportunity: (payload) => ipcRenderer.invoke('db:rpc:crm.deleteOpportunity', { ...payload, sessionToken }),
    getTasks: (payload) => ipcRenderer.invoke('db:rpc:crm.getTasks', { ...payload, sessionToken }),
    getTasksPaginated: (payload) => ipcRenderer.invoke('db:rpc:crm.getTasksPaginated', { ...payload, sessionToken }),
    createTask: (payload) => ipcRenderer.invoke('db:rpc:crm.createTask', { ...payload, sessionToken }),
    updateTask: (payload) => ipcRenderer.invoke('db:rpc:crm.updateTask', { ...payload, sessionToken }),
    deleteTask: (payload) => ipcRenderer.invoke('db:rpc:crm.deleteTask', { ...payload, sessionToken }),
    getActivities: (payload) => ipcRenderer.invoke('db:rpc:crm.getActivities', { ...payload, sessionToken }),
    getActivitiesPaginated: (payload) => ipcRenderer.invoke('db:rpc:crm.getActivitiesPaginated', { ...payload, sessionToken }),
    createActivity: (payload) => ipcRenderer.invoke('db:rpc:crm.createActivity', { ...payload, sessionToken }),
    updateActivity: (payload) => ipcRenderer.invoke('db:rpc:crm.updateActivity', { ...payload, sessionToken }),
    deleteActivity: (payload) => ipcRenderer.invoke('db:rpc:crm.deleteActivity', { ...payload, sessionToken }),
  },
  // Phase 4 slice 8 — Manufacturing typed RPC. Session-derived companyId +
  // audit userId; the renderer payload carries only editable fields + filters.
  // updateBom / updateWorkOrder use a transaction-wrapped payload ({ data }).
  manufacturing: {
    getBoms: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getBoms', { ...payload, sessionToken }),
    getAccountByCode: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getAccountByCode', { ...payload, sessionToken }),
    resolveAccount: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.resolveAccount', { ...payload, sessionToken }),
    getProductTypeInventoryAccount: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getProductTypeInventoryAccount', { ...payload, sessionToken }),
    getBomAvailabilityLines: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getBomAvailabilityLines', { ...payload, sessionToken }),
    getWorkOrderConsumptions: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getWorkOrderConsumptions', { ...payload, sessionToken }),
    getWorkOrderCostInputs: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getWorkOrderCostInputs', { ...payload, sessionToken }),
    countWorkOrderBatches: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.countWorkOrderBatches', { ...payload, sessionToken }),
    workOrderBatchExists: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.workOrderBatchExists', { ...payload, sessionToken }),
    reopenWorkOrder: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.reopenWorkOrder', { ...payload, sessionToken }),
    getStartConsumptions: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getStartConsumptions', { ...payload, sessionToken }),
    getFirstWarehouse: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getFirstWarehouse', { ...payload, sessionToken }),
    resolveIssueWarehouse: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.resolveIssueWarehouse', { ...payload, sessionToken }),
    startWorkOrder: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.startWorkOrder', { ...payload, sessionToken }),
    getWorkOrderForCompletion: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getWorkOrderForCompletion', { ...payload, sessionToken }),
    getAccountBalance: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getAccountBalance', { ...payload, sessionToken }),
    getCompletionConsumptions: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getCompletionConsumptions', { ...payload, sessionToken }),
    getProductStockAndCost: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getProductStockAndCost', { ...payload, sessionToken }),
    completeWorkOrder: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.completeWorkOrder', { ...payload, sessionToken }),
    getRichestStockWarehouse: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getRichestStockWarehouse', { ...payload, sessionToken }),
    cancelWorkOrder: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.cancelWorkOrder', { ...payload, sessionToken }),
    getBomsPaginated: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getBomsPaginated', { ...payload, sessionToken }),
    getBomById: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getBomById', { ...payload, sessionToken }),
    createBom: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.createBom', { ...payload, sessionToken }),
    updateBom: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.updateBom', { ...payload, sessionToken }),
    deleteBom: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.deleteBom', { ...payload, sessionToken }),
    getWorkOrders: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getWorkOrders', { ...payload, sessionToken }),
    getWorkOrdersPaginated: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getWorkOrdersPaginated', { ...payload, sessionToken }),
    getWorkOrderById: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getWorkOrderById', { ...payload, sessionToken }),
    createWorkOrder: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.createWorkOrder', { ...payload, sessionToken }),
    updateWorkOrder: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.updateWorkOrder', { ...payload, sessionToken }),
    deleteWorkOrder: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.deleteWorkOrder', { ...payload, sessionToken }),
    batchUpdateConsumptions: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.batchUpdateConsumptions', { ...payload, sessionToken }),
    updateConsumption: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.updateConsumption', { ...payload, sessionToken }),
    getManufacturingKpis: (payload) => ipcRenderer.invoke('db:rpc:manufacturing.getManufacturingKpis', { ...payload, sessionToken }),
  },
  // Phase 4 slice 9 — HR typed RPC. Session-derived companyId + audit
  // userId; `saveAttendance` is a custom transaction handler (no
  // UNIQUE(employee_id, date) on attendance so fetch-then-upsert is
  // required). UPDATE SQL omits `updated_at` for attendance / leaves /
  // payroll_runs where the live schema lacks the column.
  hr: {
    getEmployees: (payload) => ipcRenderer.invoke('db:rpc:hr.getEmployees', { ...payload, sessionToken }),
    getEmployeesPaginated: (payload) => ipcRenderer.invoke('db:rpc:hr.getEmployeesPaginated', { ...payload, sessionToken }),
    getEmployeeById: (payload) => ipcRenderer.invoke('db:rpc:hr.getEmployeeById', { ...payload, sessionToken }),
    createEmployee: (payload) => ipcRenderer.invoke('db:rpc:hr.createEmployee', { ...payload, sessionToken }),
    updateEmployee: (payload) => ipcRenderer.invoke('db:rpc:hr.updateEmployee', { ...payload, sessionToken }),
    deleteEmployee: (payload) => ipcRenderer.invoke('db:rpc:hr.deleteEmployee', { ...payload, sessionToken }),
    getAttendance: (payload) => ipcRenderer.invoke('db:rpc:hr.getAttendance', { ...payload, sessionToken }),
    getAttendancePaginated: (payload) => ipcRenderer.invoke('db:rpc:hr.getAttendancePaginated', { ...payload, sessionToken }),
    saveAttendance: (payload) => ipcRenderer.invoke('db:rpc:hr.saveAttendance', { ...payload, sessionToken }),
    getPayrollRuns: (payload) => ipcRenderer.invoke('db:rpc:hr.getPayrollRuns', { ...payload, sessionToken }),
    getPayrollRunsPaginated: (payload) => ipcRenderer.invoke('db:rpc:hr.getPayrollRunsPaginated', { ...payload, sessionToken }),
    createPayrollRun: (payload) => ipcRenderer.invoke('db:rpc:hr.createPayrollRun', { ...payload, sessionToken }),
    postPayrollRun: (payload) => ipcRenderer.invoke('db:rpc:hr.postPayrollRun', { ...payload, sessionToken }),
    deletePayrollRun: (payload) => ipcRenderer.invoke('db:rpc:hr.deletePayrollRun', { ...payload, sessionToken }),
    getLeaves: (payload) => ipcRenderer.invoke('db:rpc:hr.getLeaves', { ...payload, sessionToken }),
    getLeavesPaginated: (payload) => ipcRenderer.invoke('db:rpc:hr.getLeavesPaginated', { ...payload, sessionToken }),
    createLeave: (payload) => ipcRenderer.invoke('db:rpc:hr.createLeave', { ...payload, sessionToken }),
    updateLeaveStatus: (payload) => ipcRenderer.invoke('db:rpc:hr.updateLeaveStatus', { ...payload, sessionToken }),
    deleteLeave: (payload) => ipcRenderer.invoke('db:rpc:hr.deleteLeave', { ...payload, sessionToken }),
    getLeaveById: (payload) => ipcRenderer.invoke('db:rpc:hr.getLeaveById', { ...payload, sessionToken }),
    getHrPolicySettings: (payload) => ipcRenderer.invoke('db:rpc:hr.getHrPolicySettings', { ...payload, sessionToken }),
    getActivePayrollComponents: (payload) => ipcRenderer.invoke('db:rpc:hr.getActivePayrollComponents', { ...payload, sessionToken }),
    getUsedLeaveDays: (payload) => ipcRenderer.invoke('db:rpc:hr.getUsedLeaveDays', { ...payload, sessionToken }),
    getPeriodUnpaidDays: (payload) => ipcRenderer.invoke('db:rpc:hr.getPeriodUnpaidDays', { ...payload, sessionToken }),
    getPeriodOvertime: (payload) => ipcRenderer.invoke('db:rpc:hr.getPeriodOvertime', { ...payload, sessionToken }),
    resolveHrAccount: (payload) => ipcRenderer.invoke('db:rpc:hr.resolveHrAccount', { ...payload, sessionToken }),
    getEmployeeHistoryRel: (payload) => ipcRenderer.invoke('db:rpc:hr.getEmployeeHistoryRel', { ...payload, sessionToken }),
    getPayrollRunById: (payload) => ipcRenderer.invoke('db:rpc:hr.getPayrollRunById', { ...payload, sessionToken }),
    getEndOfServiceById: (payload) => ipcRenderer.invoke('db:rpc:hr.getEndOfServiceById', { ...payload, sessionToken }),
    getPayrollRunByPeriod: (payload) => ipcRenderer.invoke('db:rpc:hr.getPayrollRunByPeriod', { ...payload, sessionToken }),
    getEmployeesByIds: (payload) => ipcRenderer.invoke('db:rpc:hr.getEmployeesByIds', { ...payload, sessionToken }),
    getActiveEmployeesForPayroll: (payload) => ipcRenderer.invoke('db:rpc:hr.getActiveEmployeesForPayroll', { ...payload, sessionToken }),
    getOverlappingLeave: (payload) => ipcRenderer.invoke('db:rpc:hr.getOverlappingLeave', { ...payload, sessionToken }),
    getLiveEndOfService: (payload) => ipcRenderer.invoke('db:rpc:hr.getLiveEndOfService', { ...payload, sessionToken }),
    getCashBoxAccount: (payload) => ipcRenderer.invoke('db:rpc:hr.getCashBoxAccount', { ...payload, sessionToken }),
    getActiveEmployeeSalaries: (payload) => ipcRenderer.invoke('db:rpc:hr.getActiveEmployeeSalaries', { ...payload, sessionToken }),
    getLeaveProvisionBalance: (payload) => ipcRenderer.invoke('db:rpc:hr.getLeaveProvisionBalance', { ...payload, sessionToken }),
    getPayrollRunTotals: (payload) => ipcRenderer.invoke('db:rpc:hr.getPayrollRunTotals', { ...payload, sessionToken }),
    getEndOfServices: (payload) => ipcRenderer.invoke('db:rpc:hr.getEndOfServices', { ...payload, sessionToken }),
    getEndOfServicesPaginated: (payload) => ipcRenderer.invoke('db:rpc:hr.getEndOfServicesPaginated', { ...payload, sessionToken }),
    createEndOfService: (payload) => ipcRenderer.invoke('db:rpc:hr.createEndOfService', { ...payload, sessionToken }),
    updateEndOfServiceStatus: (payload) => ipcRenderer.invoke('db:rpc:hr.updateEndOfServiceStatus', { ...payload, sessionToken }),
    deleteEndOfService: (payload) => ipcRenderer.invoke('db:rpc:hr.deleteEndOfService', { ...payload, sessionToken }),
    getHrKpis: (payload) => ipcRenderer.invoke('db:rpc:hr.getHrKpis', { ...payload, sessionToken }),
    getDepartments: (payload) => ipcRenderer.invoke('db:rpc:hr.getDepartments', { ...payload, sessionToken }),
    createDepartment: (payload) => ipcRenderer.invoke('db:rpc:hr.createDepartment', { ...payload, sessionToken }),
    updateDepartment: (payload) => ipcRenderer.invoke('db:rpc:hr.updateDepartment', { ...payload, sessionToken }),
    deleteDepartment: (payload) => ipcRenderer.invoke('db:rpc:hr.deleteDepartment', { ...payload, sessionToken }),
    getPayrollComponentsList: (payload) => ipcRenderer.invoke('db:rpc:hr.getPayrollComponentsList', { ...payload, sessionToken }),
    createPayrollComponent: (payload) => ipcRenderer.invoke('db:rpc:hr.createPayrollComponent', { ...payload, sessionToken }),
    updatePayrollComponent: (payload) => ipcRenderer.invoke('db:rpc:hr.updatePayrollComponent', { ...payload, sessionToken }),
    deactivatePayrollComponent: (payload) => ipcRenderer.invoke('db:rpc:hr.deactivatePayrollComponent', { ...payload, sessionToken }),
  },
  // Phase 4 slice 10 — Sales typed RPC. Session-derived companyId + audit
  // userId; updateInvoice / updateQuotation / updateReturn are
  // transaction-wrapped payloads ({ data }). Posting stays on the unified
  // adapter transaction path and is not exposed as a partial typed RPC.
  sales: {
    getCustomers: (payload) => ipcRenderer.invoke('db:rpc:sales.getCustomers', { ...payload, sessionToken }),
    getCustomersPaginated: (payload) => ipcRenderer.invoke('db:rpc:sales.getCustomersPaginated', { ...payload, sessionToken }),
    getCustomerById: (payload) => ipcRenderer.invoke('db:rpc:sales.getCustomerById', { ...payload, sessionToken }),
    getLastPartyPrice: (payload) => ipcRenderer.invoke('db:rpc:sales.getLastPartyPrice', { ...payload, sessionToken }),
    createCustomer: (payload) => ipcRenderer.invoke('db:rpc:sales.createCustomer', { ...payload, sessionToken }),
    updateCustomer: (payload) => ipcRenderer.invoke('db:rpc:sales.updateCustomer', { ...payload, sessionToken }),
    deleteCustomer: (payload) => ipcRenderer.invoke('db:rpc:sales.deleteCustomer', { ...payload, sessionToken }),
    getCustomerStatement: (payload) => ipcRenderer.invoke('db:rpc:sales.getCustomerStatement', { ...payload, sessionToken }),
    getCustomerArAging: (payload) => ipcRenderer.invoke('db:rpc:sales.getCustomerArAging', { ...payload, sessionToken }),
    getInvoices: (payload) => ipcRenderer.invoke('db:rpc:sales.getInvoices', { ...payload, sessionToken }),
    getInvoiceForPostingSnapshot: (payload) => ipcRenderer.invoke('db:rpc:sales.getInvoiceForPostingSnapshot', { ...payload, sessionToken }),
    getInvoiceLinesForPosting: (payload) => ipcRenderer.invoke('db:rpc:sales.getInvoiceLinesForPosting', { ...payload, sessionToken }),
    getReturnForPostingSnapshot: (payload) => ipcRenderer.invoke('db:rpc:sales.getReturnForPostingSnapshot', { ...payload, sessionToken }),
    getReturnLinesForPosting: (payload) => ipcRenderer.invoke('db:rpc:sales.getReturnLinesForPosting', { ...payload, sessionToken }),
    getOutstandingInvoicesForCustomer: (payload) => ipcRenderer.invoke('db:rpc:sales.getOutstandingInvoicesForCustomer', { ...payload, sessionToken }),
    getPostedInvoicesWithLines: (payload) => ipcRenderer.invoke('db:rpc:sales.getPostedInvoicesWithLines', { ...payload, sessionToken }),
    getInvoicesPaginated: (payload) => ipcRenderer.invoke('db:rpc:sales.getInvoicesPaginated', { ...payload, sessionToken }),
    getInvoiceById: (payload) => ipcRenderer.invoke('db:rpc:sales.getInvoiceById', { ...payload, sessionToken }),
    createInvoice: (payload) => ipcRenderer.invoke('db:rpc:sales.createInvoice', { ...payload, sessionToken }),
    updateInvoice: (payload) => ipcRenderer.invoke('db:rpc:sales.updateInvoice', { ...payload, sessionToken }),
    deleteInvoice: (payload) => ipcRenderer.invoke('db:rpc:sales.deleteInvoice', { ...payload, sessionToken }),
    getQuotations: (payload) => ipcRenderer.invoke('db:rpc:sales.getQuotations', { ...payload, sessionToken }),
    getQuotationsPaginated: (payload) => ipcRenderer.invoke('db:rpc:sales.getQuotationsPaginated', { ...payload, sessionToken }),
    getQuotationById: (payload) => ipcRenderer.invoke('db:rpc:sales.getQuotationById', { ...payload, sessionToken }),
    createQuotation: (payload) => ipcRenderer.invoke('db:rpc:sales.createQuotation', { ...payload, sessionToken }),
    updateQuotation: (payload) => ipcRenderer.invoke('db:rpc:sales.updateQuotation', { ...payload, sessionToken }),
    sendQuotation: (payload) => ipcRenderer.invoke('db:rpc:sales.sendQuotation', { ...payload, sessionToken }),
    claimQuotation: (payload) => ipcRenderer.invoke('db:rpc:sales.claimQuotation', { ...payload, sessionToken }),
    releaseQuotation: (payload) => ipcRenderer.invoke('db:rpc:sales.releaseQuotation', { ...payload, sessionToken }),
    deleteQuotation: (payload) => ipcRenderer.invoke('db:rpc:sales.deleteQuotation', { ...payload, sessionToken }),
    getReturns: (payload) => ipcRenderer.invoke('db:rpc:sales.getReturns', { ...payload, sessionToken }),
    getReturnsPaginated: (payload) => ipcRenderer.invoke('db:rpc:sales.getReturnsPaginated', { ...payload, sessionToken }),
    getReturnById: (payload) => ipcRenderer.invoke('db:rpc:sales.getReturnById', { ...payload, sessionToken }),
    getReturnedQuantities: (payload) => ipcRenderer.invoke('db:rpc:sales.getReturnedQuantities', { ...payload, sessionToken }),
    createReturn: (payload) => ipcRenderer.invoke('db:rpc:sales.createReturn', { ...payload, sessionToken }),
    updateReturn: (payload) => ipcRenderer.invoke('db:rpc:sales.updateReturn', { ...payload, sessionToken }),
    deleteReturn: (payload) => ipcRenderer.invoke('db:rpc:sales.deleteReturn', { ...payload, sessionToken }),
  },
  // Purchases typed RPC (AP mirror of the sales slice). Session-derived
  // companyId; the supplier ledger reads (balance / statement / aging) are
  // composed main-side so the renderer never sends SQL for them.
  purchases: {
    getSuppliers: (payload) => ipcRenderer.invoke('db:rpc:purchases.getSuppliers', { ...payload, sessionToken }),
    getInvoiceLinesForPosting: (payload) => ipcRenderer.invoke('db:rpc:purchases.getInvoiceLinesForPosting', { ...payload, sessionToken }),
    updateOrder: (payload) => ipcRenderer.invoke('db:rpc:purchases.updateOrder', { ...payload, sessionToken }),
    updateReturn: (payload) => ipcRenderer.invoke('db:rpc:purchases.updateReturn', { ...payload, sessionToken }),
    claimOrderForConversion: (payload) => ipcRenderer.invoke('db:rpc:purchases.claimOrderForConversion', { ...payload, sessionToken }),
    releaseOrderClaim: (payload) => ipcRenderer.invoke('db:rpc:purchases.releaseOrderClaim', { ...payload, sessionToken }),
    createOrder: (payload) => ipcRenderer.invoke('db:rpc:purchases.createOrder', { ...payload, sessionToken }),
    deleteOrder: (payload) => ipcRenderer.invoke('db:rpc:purchases.deleteOrder', { ...payload, sessionToken }),
    deleteReturn: (payload) => ipcRenderer.invoke('db:rpc:purchases.deleteReturn', { ...payload, sessionToken }),
    getReturnForPosting: (payload) => ipcRenderer.invoke('db:rpc:purchases.getReturnForPosting', { ...payload, sessionToken }),
    getReturnLinesForPosting: (payload) => ipcRenderer.invoke('db:rpc:purchases.getReturnLinesForPosting', { ...payload, sessionToken }),
    createReturn: (payload) => ipcRenderer.invoke('db:rpc:purchases.createReturn', { ...payload, sessionToken }),
    getSuppliersPaginated: (payload) => ipcRenderer.invoke('db:rpc:purchases.getSuppliersPaginated', { ...payload, sessionToken }),
    getSupplierById: (payload) => ipcRenderer.invoke('db:rpc:purchases.getSupplierById', { ...payload, sessionToken }),
    getLastPartyPrice: (payload) => ipcRenderer.invoke('db:rpc:purchases.getLastPartyPrice', { ...payload, sessionToken }),
    getSupplierStatement: (payload) => ipcRenderer.invoke('db:rpc:purchases.getSupplierStatement', { ...payload, sessionToken }),
    getApAging: (payload) => ipcRenderer.invoke('db:rpc:purchases.getApAging', { ...payload, sessionToken }),
    getApAgingTotal: (payload) => ipcRenderer.invoke('db:rpc:purchases.getApAgingTotal', { ...payload, sessionToken }),
    getInvoices: (payload) => ipcRenderer.invoke('db:rpc:purchases.getInvoices', { ...payload, sessionToken }),
    getOutstandingInvoicesForSupplier: (payload) => ipcRenderer.invoke('db:rpc:purchases.getOutstandingInvoicesForSupplier', { ...payload, sessionToken }),
    getInvoicesPaginated: (payload) => ipcRenderer.invoke('db:rpc:purchases.getInvoicesPaginated', { ...payload, sessionToken }),
    getInvoiceById: (payload) => ipcRenderer.invoke('db:rpc:purchases.getInvoiceById', { ...payload, sessionToken }),
    getOrders: (payload) => ipcRenderer.invoke('db:rpc:purchases.getOrders', { ...payload, sessionToken }),
    getOrdersPaginated: (payload) => ipcRenderer.invoke('db:rpc:purchases.getOrdersPaginated', { ...payload, sessionToken }),
    getOrderById: (payload) => ipcRenderer.invoke('db:rpc:purchases.getOrderById', { ...payload, sessionToken }),
    getReturns: (payload) => ipcRenderer.invoke('db:rpc:purchases.getReturns', { ...payload, sessionToken }),
    getReturnsPaginated: (payload) => ipcRenderer.invoke('db:rpc:purchases.getReturnsPaginated', { ...payload, sessionToken }),
    getReturnById: (payload) => ipcRenderer.invoke('db:rpc:purchases.getReturnById', { ...payload, sessionToken }),
    getReturnedQuantities: (payload) => ipcRenderer.invoke('db:rpc:purchases.getReturnedQuantities', { ...payload, sessionToken }),
    getPurchasesKpis: (payload) => ipcRenderer.invoke('db:rpc:purchases.getPurchasesKpis', { ...payload, sessionToken }),
    createSupplier: (payload) => ipcRenderer.invoke('db:rpc:purchases.createSupplier', { ...payload, sessionToken }),
    updateSupplier: (payload) => ipcRenderer.invoke('db:rpc:purchases.updateSupplier', { ...payload, sessionToken }),
    deleteSupplier: (payload) => ipcRenderer.invoke('db:rpc:purchases.deleteSupplier', { ...payload, sessionToken }),
    createInvoice: (payload) => ipcRenderer.invoke('db:rpc:purchases.createInvoice', { ...payload, sessionToken }),
    updateInvoice: (payload) => ipcRenderer.invoke('db:rpc:purchases.updateInvoice', { ...payload, sessionToken }),
    deleteInvoice: (payload) => ipcRenderer.invoke('db:rpc:purchases.deleteInvoice', { ...payload, sessionToken }),
  },
  // POS typed RPC (module 13). Session-derived companyId + cashier userId.
  // Checkout stays renderer-composed (journal machinery) and ships through
  // the guarded transaction channel; these cover products, shifts, Z-report.
  audit: {
    log: (payload) => ipcRenderer.invoke('db:rpc:audit.log', { ...payload, sessionToken }),
    list: (payload = {}) => ipcRenderer.invoke('db:rpc:audit.list', { ...payload, sessionToken }),
  },
  tax: {
    getContext: (payload) => ipcRenderer.invoke('db:rpc:tax.getContext', { ...payload, sessionToken }),
    setContext: (payload) => ipcRenderer.invoke('db:rpc:tax.setContext', { ...payload, sessionToken }),
    findPeriod: (payload) => ipcRenderer.invoke('db:rpc:tax.findPeriod', { ...payload, sessionToken }),
    openPeriod: (payload) => ipcRenderer.invoke('db:rpc:tax.openPeriod', { ...payload, sessionToken }),
    setPeriodStatus: (payload) => ipcRenderer.invoke('db:rpc:tax.setPeriodStatus', { ...payload, sessionToken }),
    listPeriods: (payload = {}) => ipcRenderer.invoke('db:rpc:tax.listPeriods', { ...payload, sessionToken }),
    vatLegs: (payload) => ipcRenderer.invoke('db:rpc:tax.vatLegs', { ...payload, sessionToken }),
  },
  assets: {
    summary: (payload) => ipcRenderer.invoke('db:rpc:assets.summary', { ...payload, sessionToken }),
    registerTotals: (payload = {}) => ipcRenderer.invoke('db:rpc:assets.registerTotals', { ...payload, sessionToken }),
    controlLegs: (payload) => ipcRenderer.invoke('db:rpc:assets.controlLegs', { ...payload, sessionToken }),
    forecastRows: (payload = {}) => ipcRenderer.invoke('db:rpc:assets.forecastRows', { ...payload, sessionToken }),
    listRows: (payload = {}) => ipcRenderer.invoke('db:rpc:assets.listRows', { ...payload, sessionToken }),
    byId: (payload) => ipcRenderer.invoke('db:rpc:assets.byId', { ...payload, sessionToken }),
    previewRows: (payload) => ipcRenderer.invoke('db:rpc:assets.previewRows', { ...payload, sessionToken }),
    previewRefs: (payload) => ipcRenderer.invoke('db:rpc:assets.previewRefs', { ...payload, sessionToken }),
    paginatedCount: (payload) => ipcRenderer.invoke('db:rpc:assets.paginatedCount', { ...payload, sessionToken }),
    paginatedRows: (payload) => ipcRenderer.invoke('db:rpc:assets.paginatedRows', { ...payload, sessionToken }),
    txByReference: (payload) => ipcRenderer.invoke('db:rpc:assets.txByReference', { ...payload, sessionToken }),
    txLegs: (payload) => ipcRenderer.invoke('db:rpc:assets.txLegs', { ...payload, sessionToken }),
    updateFixedAsset: (payload) => ipcRenderer.invoke('db:rpc:assets.updateFixedAsset', { ...payload, sessionToken }),
    deleteFixedAsset: (payload) => ipcRenderer.invoke('db:rpc:assets.deleteFixedAsset', { ...payload, sessionToken }),
  },
  pos: {
    getProducts: (payload = {}) => ipcRenderer.invoke('db:rpc:pos.getProducts', { ...payload, sessionToken }),
    getActiveShift: (payload = {}) => ipcRenderer.invoke('db:rpc:pos.getActiveShift', { ...payload, sessionToken }),
    openShift: (payload) => ipcRenderer.invoke('db:rpc:pos.openShift', { ...payload, sessionToken }),
    closeShift: (payload) => ipcRenderer.invoke('db:rpc:pos.closeShift', { ...payload, sessionToken }),
    getShiftsPaginated: (payload) => ipcRenderer.invoke('db:rpc:pos.getShiftsPaginated', { ...payload, sessionToken }),
    getShiftSummary: (payload) => ipcRenderer.invoke('db:rpc:pos.getShiftSummary', { ...payload, sessionToken }),
    getShiftInvoices: (payload) => ipcRenderer.invoke('db:rpc:pos.getShiftInvoices', { ...payload, sessionToken }),
    getReceipt: (payload) => ipcRenderer.invoke('db:rpc:pos.getReceipt', { ...payload, sessionToken }),
    getShiftForClose: (payload) => ipcRenderer.invoke('db:rpc:pos.getShiftForClose', { ...payload, sessionToken }),
    getOpenShiftForCheckout: (payload) => ipcRenderer.invoke('db:rpc:pos.getOpenShiftForCheckout', { ...payload, sessionToken }),
    resolveWalkInCustomer: (payload) => ipcRenderer.invoke('db:rpc:pos.resolveWalkInCustomer', { ...payload, sessionToken }),
  },
  // Session-derived company scoping (Phase 4 slice 3). The renderer sends
  // no company id — the main process uses the authenticated session.
  core: {
    getCompany: (payload = {}) => ipcRenderer.invoke('db:rpc:core.getCompany', { ...payload, sessionToken }),
    updateCompany: (payload) => ipcRenderer.invoke('db:rpc:core.updateCompany', { ...payload, sessionToken }),
    getCurrencies: (payload = {}) => ipcRenderer.invoke('db:rpc:core.getCurrencies', { ...payload, sessionToken }),
    getAllCurrencies: (payload = {}) => ipcRenderer.invoke('db:rpc:core.getAllCurrencies', { ...payload, sessionToken }),
    deleteCurrency: (payload) => ipcRenderer.invoke('db:rpc:core.deleteCurrency', { ...payload, sessionToken }),
    setDefaultCurrency: (payload) => ipcRenderer.invoke('db:rpc:core.setDefaultCurrency', { ...payload, sessionToken }),
    createCurrency: (payload) => ipcRenderer.invoke('db:rpc:core.createCurrency', { ...payload, sessionToken }),
    updateCurrency: (payload) => ipcRenderer.invoke('db:rpc:core.updateCurrency', { ...payload, sessionToken }),
    getVatSettings: (payload = {}) => ipcRenderer.invoke('db:rpc:core.getVatSettings', { ...payload, sessionToken }),
    updateVatSettings: (payload) => ipcRenderer.invoke('db:rpc:core.updateVatSettings', { ...payload, sessionToken }),
    getAllVatSettings: (payload = {}) => ipcRenderer.invoke('db:rpc:core.getAllVatSettings', { ...payload, sessionToken }),
    updateVatSettingRow: (payload) => ipcRenderer.invoke('db:rpc:core.updateVatSettingRow', { ...payload, sessionToken }),
    insertVatSettingRow: (payload) => ipcRenderer.invoke('db:rpc:core.insertVatSettingRow', { ...payload, sessionToken }),
    deleteVatSetting: (payload) => ipcRenderer.invoke('db:rpc:core.deleteVatSetting', { ...payload, sessionToken }),
    getBranches: (payload = {}) => ipcRenderer.invoke('db:rpc:core.getBranches', { ...payload, sessionToken }),
    createBranch: (payload) => ipcRenderer.invoke('db:rpc:core.createBranch', { ...payload, sessionToken }),
    updateBranch: (payload) => ipcRenderer.invoke('db:rpc:core.updateBranch', { ...payload, sessionToken }),
    getSettings: (payload = {}) => ipcRenderer.invoke('db:rpc:core.getSettings', { ...payload, sessionToken }),
    getAppSettings: (payload = {}) => ipcRenderer.invoke('db:rpc:core.getAppSettings', { ...payload, sessionToken }),
    findAccountByCode: (payload) => ipcRenderer.invoke('db:rpc:core.findAccountByCode', { ...payload, sessionToken }),
    setSetting: (payload) => ipcRenderer.invoke('db:rpc:core.setSetting', { ...payload, sessionToken }),
    deleteSetting: (payload) => ipcRenderer.invoke('db:rpc:core.deleteSetting', { ...payload, sessionToken }),
    listDeletedDocuments: (payload = {}) => ipcRenderer.invoke('db:rpc:core.listDeletedDocuments', { ...payload, sessionToken }),
    restoreDocument: (payload) => ipcRenderer.invoke('db:rpc:core.restoreDocument', { ...payload, sessionToken }),
    getDefaultAccountId: (payload) => ipcRenderer.invoke('db:rpc:core.getDefaultAccountId', { ...payload, sessionToken }),
    getDocumentSequences: (payload) => ipcRenderer.invoke('db:rpc:core.getDocumentSequences', { ...payload, sessionToken }),
    updateDocumentSequence: (payload) => ipcRenderer.invoke('db:rpc:core.updateDocumentSequence', { ...payload, sessionToken }),
    peekNextDocumentNumber: (payload) => ipcRenderer.invoke('db:rpc:core.peekNextDocumentNumber', { ...payload, sessionToken }),
    getNextDocumentNumber: (payload) => ipcRenderer.invoke('db:rpc:core.getNextDocumentNumber', { ...payload, sessionToken }),
    getProductTypes: (payload) => ipcRenderer.invoke('db:rpc:core.getProductTypes', { ...payload, sessionToken }),
    getUnits: (payload) => ipcRenderer.invoke('db:rpc:core.getUnits', { ...payload, sessionToken }),
    getCashBoxes: (payload) => ipcRenderer.invoke('db:rpc:core.getCashBoxes', { ...payload, sessionToken }),
    getCostCenters: (payload) => ipcRenderer.invoke('db:rpc:core.getCostCenters', { ...payload, sessionToken }),
    getPayrollComponents: (payload) => ipcRenderer.invoke('db:rpc:core.getPayrollComponents', { ...payload, sessionToken }),
    getDefaultAccounts: (payload) => ipcRenderer.invoke('db:rpc:core.getDefaultAccounts', { ...payload, sessionToken }),
    createProductType: (payload) => ipcRenderer.invoke('db:rpc:core.createProductType', { ...payload, sessionToken }),
    updateProductType: (payload) => ipcRenderer.invoke('db:rpc:core.updateProductType', { ...payload, sessionToken }),
    deleteProductType: (payload) => ipcRenderer.invoke('db:rpc:core.deleteProductType', { ...payload, sessionToken }),
    createUnit: (payload) => ipcRenderer.invoke('db:rpc:core.createUnit', { ...payload, sessionToken }),
    updateUnit: (payload) => ipcRenderer.invoke('db:rpc:core.updateUnit', { ...payload, sessionToken }),
    deleteUnit: (payload) => ipcRenderer.invoke('db:rpc:core.deleteUnit', { ...payload, sessionToken }),
    createCashBox: (payload) => ipcRenderer.invoke('db:rpc:core.createCashBox', { ...payload, sessionToken }),
    updateCashBox: (payload) => ipcRenderer.invoke('db:rpc:core.updateCashBox', { ...payload, sessionToken }),
    deleteCashBox: (payload) => ipcRenderer.invoke('db:rpc:core.deleteCashBox', { ...payload, sessionToken }),
    createCostCenter: (payload) => ipcRenderer.invoke('db:rpc:core.createCostCenter', { ...payload, sessionToken }),
    updateCostCenter: (payload) => ipcRenderer.invoke('db:rpc:core.updateCostCenter', { ...payload, sessionToken }),
    deleteCostCenter: (payload) => ipcRenderer.invoke('db:rpc:core.deleteCostCenter', { ...payload, sessionToken }),
    createPayrollComponent: (payload) => ipcRenderer.invoke('db:rpc:core.createPayrollComponent', { ...payload, sessionToken }),
    updatePayrollComponent: (payload) => ipcRenderer.invoke('db:rpc:core.updatePayrollComponent', { ...payload, sessionToken }),
    updateDefaultAccount: (payload) => ipcRenderer.invoke('db:rpc:core.updateDefaultAccount', { ...payload, sessionToken }),
  },
});

// ─── AI Harness (LLM proxy — API key stays in main process) ─────────────────
// Every AI channel is authenticated server-side; the session token proves the
// caller's identity so the main process can derive companyId/userId itself.
contextBridge.exposeInMainWorld('electronAI', {
  getConfig: () => ipcRenderer.invoke('ai:get-config', { sessionToken }),
  saveConfig: (payload) => ipcRenderer.invoke('ai:save-config', { ...payload, sessionToken }),
  testConnection: (payload) => ipcRenderer.invoke('ai:test-connection', { ...payload, sessionToken }),
  listModels: (payload) => ipcRenderer.invoke('ai:list-models', { ...payload, sessionToken }),
  complete: (payload) => ipcRenderer.invoke('ai:complete', { ...payload, sessionToken }),
  jevSystemOne: (payload) => ipcRenderer.invoke('ai:jev-systemone', { ...payload, sessionToken }),
  // Push-based streaming — each stream gets a unique id and its own IPC
  // channels so a stale/abandoned stream can never deliver chunks into, or
  // wipe the listeners of, another one (stop-then-resend used to corrupt
  // the new stream via the old shared 'ai:stream-chunk' channel).
  startStream: (payload) => ipcRenderer.send('ai:start-stream', { ...payload, sessionToken }),
  subscribeStream: (streamId, onChunk, onDone) => {
    const chunkCh = `ai:stream-chunk:${streamId}`;
    const doneCh = `ai:stream-done:${streamId}`;
    const chunkFn = (_event, chunk) => onChunk(chunk);
    const doneFn = (_event, result) => onDone(result);
    ipcRenderer.on(chunkCh, chunkFn);
    ipcRenderer.on(doneCh, doneFn);
    return () => {
      ipcRenderer.removeListener(chunkCh, chunkFn);
      ipcRenderer.removeListener(doneCh, doneFn);
    };
  },
  stopStream: (payload) => ipcRenderer.send('ai:stop-stream', { ...payload, sessionToken }),
  onStreamChunk: (callback) => ipcRenderer.on('ai:stream-chunk', (_event, chunk) => callback(chunk)),
  onStreamDone: (callback) => ipcRenderer.on('ai:stream-done', (_event, result) => callback(result)),
  removeStreamListeners: () => {
    ipcRenderer.removeAllListeners('ai:stream-chunk');
    ipcRenderer.removeAllListeners('ai:stream-done');
  },
  listSessions: () => ipcRenderer.invoke('ai:list-sessions', { sessionToken }),
  getSessionMessages: (payload) => ipcRenderer.invoke('ai:get-session-messages', { ...payload, sessionToken }),
  saveSession: (payload) => ipcRenderer.invoke('ai:save-session', { ...payload, sessionToken }),
  renameSession: (payload) => ipcRenderer.invoke('ai:rename-session', { ...payload, sessionToken }),
  deleteSession: (payload) => ipcRenderer.invoke('ai:delete-session', { ...payload, sessionToken }),
  purgeOldSessions: () => ipcRenderer.invoke('ai:purge-old-sessions', { sessionToken }),
  batchCreate: (payload) => ipcRenderer.invoke('ai:batch-create', { ...payload, sessionToken }),
  batchAppend: (payload) => ipcRenderer.invoke('ai:batch-append', { ...payload, sessionToken }),
  batchCommit: (payload) => ipcRenderer.invoke('ai:batch-commit', { ...payload, sessionToken }),
  batchIndex: (payload) => ipcRenderer.invoke('ai:batch-index', { ...payload, sessionToken }),
  batchFindTwin: (payload) => ipcRenderer.invoke('ai:batch-find-twin', { ...payload, sessionToken }),
  batchClaim: (payload) => ipcRenderer.invoke('ai:batch-claim', { ...payload, sessionToken }),
  batchItemDone: (payload) => ipcRenderer.invoke('ai:batch-item-done', { ...payload, sessionToken }),
  batchItemFail: (payload) => ipcRenderer.invoke('ai:batch-item-fail', { ...payload, sessionToken }),
  batchSetStatus: (payload) => ipcRenderer.invoke('ai:batch-set-status', { ...payload, sessionToken }),
  batchClear: (payload) => ipcRenderer.invoke('ai:batch-clear', { ...payload, sessionToken }),
  batchRetryFailed: (payload) => ipcRenderer.invoke('ai:batch-retry-failed', { ...payload, sessionToken }),
  batchRecover: (payload) => ipcRenderer.invoke('ai:batch-recover', { ...payload, sessionToken }),
  batchRelease: (payload) => ipcRenderer.invoke('ai:batch-release', { ...payload, sessionToken }),
  batchGet: (payload) => ipcRenderer.invoke('ai:batch-get', { ...payload, sessionToken }),
  batchList: (payload) => ipcRenderer.invoke('ai:batch-list', { ...payload, sessionToken }),
});

// ─── App Environment Info ─────────────────────────────────────────────────────
contextBridge.exposeInMainWorld('electronEnv', {
  isElectron: true,
  platform: process.platform,
});

// ─── App Updater (GitHub Releases — silent background download + banner) ───
// Renderer shows the banner (UpdateBanner) via GitHub API polling on web,
// and via these IPC events on desktop (electron-updater). Restart is always
// user-confirmed (quitAndInstall from the banner); quitting also installs
// silently via autoInstallOnAppQuit.
contextBridge.exposeInMainWorld('electronUpdater', {
  getVersion: () => ipcRenderer.invoke('app:getVersion'),
  checkForUpdates: () => ipcRenderer.invoke('app:checkForUpdates'),
  downloadUpdate: () => ipcRenderer.invoke('app:downloadUpdate'),
  getUpdateCaps: () => ipcRenderer.invoke('app:updateCaps'),
  quitAndInstall: () => ipcRenderer.invoke('app:quitAndInstall'),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  setChannel: (channel) => ipcRenderer.invoke('app:setUpdateChannel', channel),
  onChecking: (cb) => { const fn = () => cb(); ipcRenderer.on('update:checking', fn); return () => ipcRenderer.removeListener('update:checking', fn); },
  onAvailable: (cb) => { const fn = (_e, info) => cb(info); ipcRenderer.on('update:available', fn); return () => ipcRenderer.removeListener('update:available', fn); },
  onNotAvailable: (cb) => { const fn = (_e, info) => cb(info); ipcRenderer.on('update:not-available', fn); return () => ipcRenderer.removeListener('update:not-available', fn); },
  onProgress: (cb) => { const fn = (_e, p) => cb(p); ipcRenderer.on('update:progress', fn); return () => ipcRenderer.removeListener('update:progress', fn); },
  onDownloaded: (cb) => { const fn = (_e, info) => cb(info); ipcRenderer.on('update:downloaded', fn); return () => ipcRenderer.removeListener('update:downloaded', fn); },
  onError: (cb) => { const fn = (_e, msg) => cb(msg); ipcRenderer.on('update:error', fn); return () => ipcRenderer.removeListener('update:error', fn); },
});

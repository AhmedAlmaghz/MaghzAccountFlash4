import React, { useEffect } from 'react';
import { BrowserRouter, HashRouter, Routes, Route, useNavigate, useLocation, Outlet, Navigate } from 'react-router-dom';
import { isElectron } from '@/core/database/adapters';
import { PageLoader } from '@/core/ui/components/PageLoader';
import { AppLayout } from './layout';
import { useAuthStore } from '@/modules/auth/store';
import { useCanAccessModule } from '@/modules/auth/hooks/usePermission';
import type { Permission } from '@/modules/auth/types';

// Lazy load modules for better performance
const DashboardPage = React.lazy(() => import('@/modules/reports/dashboards/MainDashboard'));
const AccountingPage = React.lazy(() => import('@/modules/accounting/components/AccountingPage'));
const InventoryPage = React.lazy(() => import('@/modules/inventory/components/InventoryPage'));
const SalesPage = React.lazy(() => import('@/modules/sales/components/SalesPage'));
const PurchasesPage = React.lazy(() => import('@/modules/purchases/components/PurchasesPage'));
const ManufacturingPage = React.lazy(() => import('@/modules/manufacturing/components/ManufacturingPage'));
const HrPage = React.lazy(() => import('@/modules/hr/components/HrPage'));
const CrmPage = React.lazy(() => import('@/modules/crm/components/CrmPage'));
const ReportsPage = React.lazy(() => import('@/modules/reports/ReportsHubPage'));

// Analytical reports
const SalesAnalysisReport = React.lazy(() => import('@/modules/reports/SalesAnalysisReport'));
const AnalyticsExplorerPage = React.lazy(() => import('@/modules/reports/AnalyticsExplorerPage'));
const SalesDetailedReport = React.lazy(() => import('@/modules/reports/SalesDetailedReport'));
const PurchaseDetailedReport = React.lazy(() => import('@/modules/reports/PurchaseDetailedReport'));
const InventoryDetailedReport = React.lazy(() => import('@/modules/reports/InventoryDetailedReport'));
const GeneralLedgerReport = React.lazy(() => import('@/modules/reports/GeneralLedgerReport'));
const VoucherDetailedReport = React.lazy(() => import('@/modules/reports/VoucherDetailedReport'));
const CashBoxDetailedReport = React.lazy(() => import('@/modules/reports/CashBoxDetailedReport'));
const JournalEntryDetailedReport = React.lazy(() => import('@/modules/reports/JournalEntryDetailedReport'));
const InventoryAnalysisReport = React.lazy(() => import('@/modules/reports/InventoryAnalysisReport'));
const LowStockAlertReport = React.lazy(() => import('@/modules/reports/LowStockAlertReport'));
const StockMovementReport = React.lazy(() => import('@/modules/reports/StockMovementReport'));
const StockValuationReport = React.lazy(() => import('@/modules/reports/StockValuationReport'));
const CustomerStatementReport = React.lazy(() => import('@/modules/reports/CustomerStatementReport'));
const SupplierStatementReport = React.lazy(() => import('@/modules/reports/SupplierStatementReport'));
const ProfitAnalysisReport = React.lazy(() => import('@/modules/reports/ProfitAnalysisReport'));
const CustomReportBuilder = React.lazy(() => import('@/modules/reports/components/CustomReportBuilder'));
const LeadConversionReport = React.lazy(() => import('@/modules/reports/LeadConversionReport'));
const OpportunityPipelineReport = React.lazy(() => import('@/modules/reports/OpportunityPipelineReport'));
const TrialBalanceReportPage = React.lazy(() => import('@/modules/reports/TrialBalancePage'));
const PayrollReportPage = React.lazy(() => import('@/modules/reports/PayrollReportPage'));
const AttendanceReportPage = React.lazy(() => import('@/modules/reports/AttendanceReportPage'));
const EndOfServiceReportPage = React.lazy(() => import('@/modules/reports/EndOfServiceReportPage'));
const RepPerformancePage = React.lazy(() => import('@/modules/reports/RepPerformancePage'));
const SalesCommissionReportPage = React.lazy(() => import('@/modules/reports/SalesCommissionReportPage'));
const InventoryItemLedgerPage = React.lazy(() => import('@/modules/reports/InventoryItemLedgerPage'));
const StockDiffReportPage = React.lazy(() => import('@/modules/reports/StockDiffReportPage'));
const ManufacturingVariancePage = React.lazy(() => import('@/modules/reports/ManufacturingVariancePage'));
const ProductionCostReportPage = React.lazy(() => import('@/modules/reports/ProductionCostReportPage'));
const DocInvoiceDetailsPage = React.lazy(() => import('@/modules/reports/DocInvoiceDetailsPage'));
const FixedAssetsDepreciationReportPage = React.lazy(() => import('@/modules/reports/FixedAssetsDepreciationReportPage'));

// Auth pages
const LoginPage = React.lazy(() => import('@/modules/auth/components/LoginPage'));
const UsersPage = React.lazy(() => import('@/modules/auth/components/UsersPage'));
const RolesPage = React.lazy(() => import('@/modules/auth/components/RolesPage'));
const AuditLogPage = React.lazy(() => import('@/modules/auth/components/AuditLogPage'));
const DeletedDocumentsPage = React.lazy(() => import('@/modules/settings/components/DeletedDocumentsPage'));

// Accounting sub-pages
const ChartOfAccounts = React.lazy(() => import('@/modules/accounting/components/ChartOfAccounts'));
const JournalEntriesPage = React.lazy(() => import('@/modules/accounting/components/JournalEntriesPage'));
const TrialBalancePage = React.lazy(() => import('@/modules/accounting/components/TrialBalancePage'));
const BalanceSheetPage = React.lazy(() => import('@/modules/accounting/components/BalanceSheetPage'));
const ProfitLossPage = React.lazy(() => import('@/modules/accounting/components/ProfitLossPage'));
const CashFlowPage = React.lazy(() => import('@/modules/accounting/components/CashFlowPage'));
const ReceiptVouchersPage = React.lazy(() => import('@/modules/accounting/components/ReceiptVouchersPage'));
const PaymentVouchersPage = React.lazy(() => import('@/modules/accounting/components/PaymentVouchersPage'));
const AccountLedgerPage = React.lazy(() => import('@/modules/accounting/components/AccountLedgerPage'));
const JournalEntryEditorPage = React.lazy(() => import('@/modules/accounting/components/JournalEntryEditorPage'));
const ReceiptVoucherEditorPage = React.lazy(() => import('@/modules/accounting/components/VoucherEditorPage').then((m) => ({ default: m.ReceiptVoucherEditorPage })));
const PaymentVoucherEditorPage = React.lazy(() => import('@/modules/accounting/components/VoucherEditorPage').then((m) => ({ default: m.PaymentVoucherEditorPage })));
const YearEndClosePage = React.lazy(() => import('@/modules/accounting/components/YearEndClosePage'));
const FixedAssetsPage = React.lazy(() => import('@/modules/accounting/components/FixedAssetsPage'));

// Inventory sub-pages
const ProductsPage = React.lazy(() => import('@/modules/inventory/components/ProductsPage'));
const ProductEditorPage = React.lazy(() => import('@/modules/inventory/components/ProductEditorPage'));
const WarehousesPage = React.lazy(() => import('@/modules/inventory/components/WarehousesPage'));
  const InventoryTransactionsPage = React.lazy(() => import('@/modules/inventory/components/InventoryTransactionsPage'));
  const StockAdjustmentPage = React.lazy(() => import('@/modules/inventory/components/StockAdjustmentPage'));
  const StockPage = React.lazy(() => import('@/modules/inventory/components/StockPage'));

  // Sales sub-pages
const InvoicesPage = React.lazy(() => import('@/modules/sales/components/InvoicesPage'));
const SalesInvoiceEditorPage = React.lazy(() => import('@/modules/sales/components/SalesInvoiceEditorPage'));
const QuotationEditorPage = React.lazy(() => import('@/modules/sales/components/QuotationEditorPage'));
const SalesReturnEditorPage = React.lazy(() => import('@/modules/sales/components/SalesReturnEditorPage'));
const CustomersPage = React.lazy(() => import('@/modules/sales/components/CustomersPage'));
const CustomerEditorPage = React.lazy(() => import('@/modules/sales/components/CustomerEditorPage'));
const QuotationsPage = React.lazy(() => import('@/modules/sales/components/QuotationsPage'));
const SalesReturnsPage = React.lazy(() => import('@/modules/sales/components/SalesReturnsPage'));

// POS pages — terminal is a full-screen shell OUTSIDE AppLayout (no sidebar)
const PosTerminalPage = React.lazy(() => import('@/modules/pos/components/PosTerminalPage'));
const PosShiftsPage = React.lazy(() => import('@/modules/pos/components/PosShiftsPage'));
const PosSettingsPage = React.lazy(() => import('@/modules/pos/components/PosSettingsPage'));
const PosReportsPage = React.lazy(() => import('@/modules/pos/components/PosReportsPage'));

// Purchases sub-pages
const PurchaseInvoicesPage = React.lazy(() => import('@/modules/purchases/components/PurchaseInvoicesPage'));
const PurchaseInvoiceEditorPage = React.lazy(() => import('@/modules/purchases/components/PurchaseInvoiceEditorPage'));
const PurchaseOrderEditorPage = React.lazy(() => import('@/modules/purchases/components/PurchaseOrderEditorPage'));
const PurchaseReturnEditorPage = React.lazy(() => import('@/modules/purchases/components/PurchaseReturnEditorPage'));
const PurchaseOrdersPage = React.lazy(() => import('@/modules/purchases/components/PurchaseOrdersPage'));
const SuppliersPage = React.lazy(() => import('@/modules/purchases/components/SuppliersPage'));
const SupplierEditorPage = React.lazy(() => import('@/modules/purchases/components/SupplierEditorPage'));
const PurchaseReturnsPage = React.lazy(() => import('@/modules/purchases/components/PurchaseReturnsPage'));

// Manufacturing sub-pages
const WorkOrdersPage = React.lazy(() => import('@/modules/manufacturing/components/WorkOrdersPage'));
const BomEditorPage = React.lazy(() => import('@/modules/manufacturing/components/BomEditorPage'));
const BomPage = React.lazy(() => import('@/modules/manufacturing/components/BomPage'));
const ProductionCostReport = React.lazy(() => import('@/modules/manufacturing/components/ProductionCostReport'));
const VarianceAnalysisReport = React.lazy(() => import('@/modules/manufacturing/components/VarianceAnalysisReport'));

// HR sub-pages
const EmployeesPage = React.lazy(() => import('@/modules/hr/components/EmployeesPage'));
const AttendancePage = React.lazy(() => import('@/modules/hr/components/AttendancePage'));
const PayrollPage = React.lazy(() => import('@/modules/hr/components/PayrollPage'));
const LeavesPage = React.lazy(() => import('@/modules/hr/components/LeavesPage'));
const EndOfServicePage = React.lazy(() => import('@/modules/hr/components/EndOfServicePage'));
const DepartmentsPage = React.lazy(() => import('@/modules/hr/components/DepartmentsPage'));

// CRM sub-pages
const LeadsPage = React.lazy(() => import('@/modules/crm/components/LeadsPage'));
const OpportunitiesPage = React.lazy(() => import('@/modules/crm/components/OpportunitiesPage'));
const TasksPage = React.lazy(() => import('@/modules/crm/components/TasksPage'));
const ActivitiesPage = React.lazy(() => import('@/modules/crm/components/ActivitiesPage'));

// AI pages
const AiChatPage = React.lazy(() => import('@/modules/ai/components/AiChatPage'));
const AiSettingsPage = React.lazy(() => import('@/modules/ai/components/AiSettingsPage'));
const AiDiagnosticsPage = React.lazy(() => import('@/modules/ai/components/AiDiagnosticsPage'));

// Settings with nested routes
const SettingsLayout = React.lazy(() => import('@/modules/core/components/SettingsPage'));
const CompanySetup = React.lazy(() => import('@/modules/settings/components/CompanySetupPage'));
const CurrenciesPage = React.lazy(() => import('@/modules/settings/components/CurrenciesPage'));
const VatSettingsPage = React.lazy(() => import('@/modules/settings/components/VatSettingsPage'));
const HrSettingsPage = React.lazy(() => import('@/modules/settings/components/HrSettingsPage'));
const PayrollComponentsPage = React.lazy(() => import('@/modules/settings/components/PayrollComponentsPage'));
const BranchesPage = React.lazy(() => import('@/modules/settings/components/BranchesPage'));
const BackupPage = React.lazy(() => import('@/modules/core/components/BackupPage'));
const ResetOnboardingPage = React.lazy(() => import('@/modules/settings/components/ResetOnboardingPage'));

// New admin screens
const DocumentSequencesPage = React.lazy(() => import('@/modules/settings/components/DocumentSequencesPage'));
const ProductTypesPage = React.lazy(() => import('@/modules/settings/components/ProductTypesPage'));
const ProductCategoriesPage = React.lazy(() => import('@/modules/settings/components/ProductCategoriesPage'));
const DefaultAccountsPage = React.lazy(() => import('@/modules/settings/components/DefaultAccountsPage'));
const UnitsPage = React.lazy(() => import('@/modules/settings/components/UnitsPage'));
const CashBoxesPage = React.lazy(() => import('@/modules/settings/components/CashBoxesPage'));
const CostCentersPage = React.lazy(() => import('@/modules/settings/components/CostCentersPage'));
const DatabaseSettingsPage = React.lazy(() => import('@/modules/settings/components/DatabaseSettingsPage'));
const HostingPage = React.lazy(() => import('@/modules/settings/components/HostingPage'));
const ThemeSettingsPage = React.lazy(() => import('@/modules/settings/components/ThemeSettingsPage'));
const AboutPage = React.lazy(() => import('@/modules/settings/components/AboutPage'));

const withSuspense = (Component: React.ComponentType) => (
  <React.Suspense fallback={<PageLoader />}>
    <Component />
  </React.Suspense>
);

// Protected Route wrapper
const ProtectedRoute = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const isLoading = useAuthStore((state) => state.isLoading);

  useEffect(() => {
    if (!isLoading && !isAuthenticated && location.pathname !== '/login') {
      navigate('/login');
    }
  }, [isAuthenticated, isLoading, navigate, location]);

  if (isLoading) return <PageLoader />;
  if (!isAuthenticated) return null;

  return <Outlet />;
};

type Module = 'core' | 'accounting' | 'inventory' | 'sales' | 'pos' | 'purchases' | 'manufacturing' | 'hr' | 'crm' | 'reports' | 'settings' | 'ai';

// Route-level RBAC guard. Hiding a menu item is not protection — the URL is
// still reachable directly. Each module's pages are wrapped so a user without
// module access lands back on the dashboard. Mirrors the sidebar logic:
// `module` = view/own/create access; an explicit `permission` covers one-offs.
const PermissionRoute: React.FC<{ module?: Module; permission?: Permission }> = ({ module, permission }) => {
  const user = useAuthStore((s) => s.user);
  useAuthStore((s) => s.permissions);
  const moduleAccess = useCanAccessModule(module ?? 'core');

  if (user) {
    const allowed = module !== undefined
      ? moduleAccess
      : permission ? useAuthStore.getState().hasPermission(permission) : true;
    if (!allowed) return <Navigate to="/" replace />;
  }
  return <Outlet />;
};

const Router = isElectron() ? HashRouter : BrowserRouter;

export const AppRouter: React.FC = () => {
  return (
    <Router>
      <Routes>
        {/* Public route */}
        <Route path="/login" element={withSuspense(LoginPage)} />
        
        {/* Protected layout route */}
        <Route element={<ProtectedRoute />}>
          {/* App layout route — renders Outlet inside AppLayout shell */}
          <Route element={<AppLayout />}>
            <Route path="/" element={withSuspense(DashboardPage)} />

            {/* Accounting with nested routes */}
            <Route element={<PermissionRoute module="accounting" />}>
              <Route path="/accounting" element={withSuspense(AccountingPage)}>
                <Route path="chart" element={withSuspense(ChartOfAccounts)} />
                <Route path="journal" element={withSuspense(JournalEntriesPage)} />
                <Route path="journal/new" element={withSuspense(JournalEntryEditorPage)} />
                <Route path="journal/:id" element={withSuspense(JournalEntryEditorPage)} />
                <Route path="trial" element={withSuspense(TrialBalancePage)} />
                <Route path="balance" element={withSuspense(BalanceSheetPage)} />
                <Route path="profit" element={withSuspense(ProfitLossPage)} />
                <Route path="cashflow" element={withSuspense(CashFlowPage)} />
                <Route path="receipt-vouchers" element={withSuspense(ReceiptVouchersPage)} />
                <Route path="receipt-vouchers/new" element={withSuspense(ReceiptVoucherEditorPage)} />
                <Route path="receipt-vouchers/:id" element={withSuspense(ReceiptVoucherEditorPage)} />
                <Route path="payment-vouchers" element={withSuspense(PaymentVouchersPage)} />
                <Route path="payment-vouchers/new" element={withSuspense(PaymentVoucherEditorPage)} />
                <Route path="payment-vouchers/:id" element={withSuspense(PaymentVoucherEditorPage)} />
                <Route path="ledger" element={withSuspense(AccountLedgerPage)} />
                <Route path="year-end" element={withSuspense(YearEndClosePage)} />
                <Route path="fixed-assets" element={withSuspense(FixedAssetsPage)} />
              </Route>
            </Route>

            {/* Inventory with nested routes */}
            <Route element={<PermissionRoute module="inventory" />}>
              <Route path="/inventory" element={withSuspense(InventoryPage)}>
                <Route path="products" element={withSuspense(ProductsPage)} />
                <Route path="products/new" element={withSuspense(ProductEditorPage)} />
                <Route path="products/:id" element={withSuspense(ProductEditorPage)} />
                <Route path="warehouses" element={withSuspense(WarehousesPage)} />
                <Route path="stock" element={withSuspense(StockPage)} />
                <Route path="transactions" element={withSuspense(InventoryTransactionsPage)} />
                <Route path="adjustments" element={withSuspense(StockAdjustmentPage)} />
              </Route>
            </Route>

            {/* Sales with nested routes */}
            <Route element={<PermissionRoute module="sales" />}>
              <Route path="/sales" element={withSuspense(SalesPage)}>
                <Route path="invoices" element={withSuspense(InvoicesPage)} />
                <Route path="invoices/new" element={withSuspense(SalesInvoiceEditorPage)} />
                <Route path="invoices/:id" element={withSuspense(SalesInvoiceEditorPage)} />
                <Route path="customers" element={withSuspense(CustomersPage)} />
                <Route path="customers/new" element={withSuspense(CustomerEditorPage)} />
                <Route path="customers/:id" element={withSuspense(CustomerEditorPage)} />
                <Route path="quotations" element={withSuspense(QuotationsPage)} />
                <Route path="quotations/new" element={withSuspense(QuotationEditorPage)} />
                <Route path="quotations/:id" element={withSuspense(QuotationEditorPage)} />
                <Route path="returns" element={withSuspense(SalesReturnsPage)} />
                <Route path="returns/new" element={withSuspense(SalesReturnEditorPage)} />
                <Route path="returns/:id" element={withSuspense(SalesReturnEditorPage)} />
              </Route>
            </Route>

            {/* Purchases with nested routes */}
            <Route element={<PermissionRoute module="purchases" />}>
              <Route path="/purchases" element={withSuspense(PurchasesPage)}>
                <Route path="invoices" element={withSuspense(PurchaseInvoicesPage)} />
                <Route path="invoices/new" element={withSuspense(PurchaseInvoiceEditorPage)} />
                <Route path="invoices/:id" element={withSuspense(PurchaseInvoiceEditorPage)} />
                <Route path="orders" element={withSuspense(PurchaseOrdersPage)} />
                <Route path="orders/new" element={withSuspense(PurchaseOrderEditorPage)} />
                <Route path="orders/:id" element={withSuspense(PurchaseOrderEditorPage)} />
                <Route path="suppliers" element={withSuspense(SuppliersPage)} />
                <Route path="suppliers/new" element={withSuspense(SupplierEditorPage)} />
                <Route path="suppliers/:id" element={withSuspense(SupplierEditorPage)} />
                <Route path="returns" element={withSuspense(PurchaseReturnsPage)} />
                <Route path="returns/new" element={withSuspense(PurchaseReturnEditorPage)} />
                <Route path="returns/:id" element={withSuspense(PurchaseReturnEditorPage)} />
              </Route>
            </Route>

            {/* Manufacturing with nested routes */}
            <Route element={<PermissionRoute module="manufacturing" />}>
              <Route path="/manufacturing" element={withSuspense(ManufacturingPage)}>
                <Route path="work-orders" element={withSuspense(WorkOrdersPage)} />
                {/* v0.28.3 parity: creation/editing happens in this page's modal
                    (BOM-derived lines, batch quantity, actual consumption and
                    status flow). Keep legacy deep links on the same page. */}
                <Route path="work-orders/new" element={withSuspense(WorkOrdersPage)} />
                <Route path="work-orders/:id" element={withSuspense(WorkOrdersPage)} />
                <Route path="bom" element={withSuspense(BomPage)} />
                <Route path="bom/new" element={withSuspense(BomEditorPage)} />
                <Route path="bom/:id" element={withSuspense(BomEditorPage)} />
                <Route path="cost-report" element={withSuspense(ProductionCostReport)} />
                <Route path="variance-report" element={withSuspense(VarianceAnalysisReport)} />
              </Route>
            </Route>

            {/* HR with nested routes */}
            <Route element={<PermissionRoute module="hr" />}>
              <Route path="/hr" element={withSuspense(HrPage)}>
                <Route path="employees" element={withSuspense(EmployeesPage)} />
                <Route path="attendance" element={withSuspense(AttendancePage)} />
                <Route path="payroll" element={withSuspense(PayrollPage)} />
                <Route path="leaves" element={withSuspense(LeavesPage)} />
                <Route path="end-of-service" element={withSuspense(EndOfServicePage)} />
                <Route path="departments" element={withSuspense(DepartmentsPage)} />
              </Route>
            </Route>

            {/* CRM with nested routes */}
            <Route element={<PermissionRoute module="crm" />}>
              <Route path="/crm" element={withSuspense(CrmPage)}>
                <Route path="leads" element={withSuspense(LeadsPage)} />
                <Route path="opportunities" element={withSuspense(OpportunitiesPage)} />
                <Route path="tasks" element={withSuspense(TasksPage)} />
                <Route path="activities" element={withSuspense(ActivitiesPage)} />
              </Route>
            </Route>

            {/* Reports hub & analytical reports */}
            <Route element={<PermissionRoute module="reports" />}>
              <Route path="/reports" element={withSuspense(ReportsPage)} />
              <Route path="/reports/sales-analysis" element={withSuspense(SalesAnalysisReport)} />
              <Route path="/reports/sales-detailed" element={withSuspense(SalesDetailedReport)} />
              <Route path="/reports/purchases-detailed" element={withSuspense(PurchaseDetailedReport)} />
              <Route path="/reports/inventory-detailed" element={withSuspense(InventoryDetailedReport)} />
              <Route path="/reports/general-ledger" element={withSuspense(GeneralLedgerReport)} />
              <Route path="/reports/vouchers-detailed" element={withSuspense(VoucherDetailedReport)} />
              <Route path="/reports/cash-boxes-detailed" element={withSuspense(CashBoxDetailedReport)} />
              <Route path="/reports/journal-detailed" element={withSuspense(JournalEntryDetailedReport)} />
              
              <Route path="/reports/inventory-analysis" element={withSuspense(InventoryAnalysisReport)} />
              <Route path="/reports/low-stock-alert" element={withSuspense(LowStockAlertReport)} />
              <Route path="/reports/stock-movement" element={withSuspense(StockMovementReport)} />
              <Route path="/reports/stock-valuation" element={withSuspense(StockValuationReport)} />
              <Route path="/reports/customer-statement" element={withSuspense(CustomerStatementReport)} />
              <Route path="/reports/supplier-statement" element={withSuspense(SupplierStatementReport)} />
              <Route path="/reports/profit-analysis" element={withSuspense(ProfitAnalysisReport)} />
              <Route path="/reports/custom-builder" element={withSuspense(CustomReportBuilder)} />
              <Route path="/reports/analytics-explorer" element={withSuspense(AnalyticsExplorerPage)} />
              <Route path="/reports/lead-conversion" element={withSuspense(LeadConversionReport)} />
              <Route path="/reports/opportunity-pipeline" element={withSuspense(OpportunityPipelineReport)} />
              <Route path="/reports/trial-balance" element={withSuspense(TrialBalanceReportPage)} />
              <Route path="/reports/payroll" element={withSuspense(PayrollReportPage)} />
              <Route path="/reports/attendance" element={withSuspense(AttendanceReportPage)} />
              <Route path="/reports/end-of-service" element={withSuspense(EndOfServiceReportPage)} />
              <Route path="/reports/rep-performance" element={withSuspense(RepPerformancePage)} />
              <Route path="/reports/sales-commission" element={withSuspense(SalesCommissionReportPage)} />
              <Route path="/reports/inventory-item-ledger" element={withSuspense(InventoryItemLedgerPage)} />
              <Route path="/reports/stock-diff" element={withSuspense(StockDiffReportPage)} />
              <Route path="/reports/manufacturing-variance" element={withSuspense(ManufacturingVariancePage)} />
              <Route path="/reports/production-cost" element={withSuspense(ProductionCostReportPage)} />
              <Route path="/reports/doc-invoices" element={withSuspense(DocInvoiceDetailsPage)} />
              <Route path="/reports/fixed-assets-depreciation" element={withSuspense(FixedAssetsDepreciationReportPage)} />
            </Route>

            <Route element={<PermissionRoute permission="settings.users" />}>
              <Route path="/users" element={withSuspense(UsersPage)} />
            </Route>
            <Route element={<PermissionRoute permission="settings.roles" />}>
              <Route path="/roles" element={withSuspense(RolesPage)} />
            </Route>
            <Route element={<PermissionRoute permission="settings.audit_log" />}>
              <Route path="/audit-logs" element={withSuspense(AuditLogPage)} />
              <Route path="/deleted-documents" element={withSuspense(DeletedDocumentsPage)} />
            </Route>

            {/* Settings with nested routes */}
            <Route element={<PermissionRoute module="settings" />}>
              <Route path="/settings" element={withSuspense(SettingsLayout)}>
                <Route index element={<Navigate to="company" replace />} />
                <Route path="company" element={withSuspense(CompanySetup)} />
                <Route path="themes" element={withSuspense(ThemeSettingsPage)} />
                <Route path="currencies" element={withSuspense(CurrenciesPage)} />
                <Route path="vat" element={withSuspense(VatSettingsPage)} />
          <Route path="hr-policies" element={withSuspense(HrSettingsPage)} />
                <Route path="payroll-components" element={withSuspense(PayrollComponentsPage)} />
                <Route path="branches" element={withSuspense(BranchesPage)} />
                <Route path="backup" element={withSuspense(BackupPage)} />
                <Route path="document-sequences" element={withSuspense(DocumentSequencesPage)} />
                <Route path="product-types" element={withSuspense(ProductTypesPage)} />
                <Route path="product-categories" element={withSuspense(ProductCategoriesPage)} />
                <Route path="default-accounts" element={withSuspense(DefaultAccountsPage)} />
                <Route path="units" element={withSuspense(UnitsPage)} />
                <Route path="cash-boxes" element={withSuspense(CashBoxesPage)} />
                <Route path="cost-centers" element={withSuspense(CostCentersPage)} />
                <Route path="database" element={withSuspense(DatabaseSettingsPage)} />
                <Route path="hosting" element={withSuspense(HostingPage)} />
                <Route path="about" element={withSuspense(AboutPage)} />
                <Route path="users" element={<Navigate to="/users" replace />} />
                <Route path="reset" element={withSuspense(ResetOnboardingPage)} />
              </Route>
              {/* AI settings configure provider API keys — gated at the ROUTE
                  level by ai.settings, not just the sidebar entry, so a
                  settings.view-only user cannot reach the key form by URL. */}
              <Route element={<PermissionRoute permission="ai.settings" />}>
                <Route path="/settings/ai" element={withSuspense(AiSettingsPage)} />
              </Route>
            </Route>

            {/* AI Chat */}
            <Route element={<PermissionRoute module="ai" />}>
              <Route path="/ai" element={withSuspense(AiChatPage)} />
              <Route path="/ai/diagnostics" element={withSuspense(AiDiagnosticsPage)} />
            </Route>

            {/* POS management pages (inside the app shell) */}
            <Route element={<PermissionRoute module="pos" />}>
              <Route path="/pos/shifts" element={withSuspense(PosShiftsPage)} />
              <Route path="/pos/reports" element={withSuspense(PosReportsPage)} />
              <Route path="/pos/settings" element={withSuspense(PosSettingsPage)} />
            </Route>
          </Route>
        </Route>

        {/* POS terminal — a FULL-SCREEN shell that is a SIBLING of the
            AppLayout route (own h-dvh layout, no sidebar/header), still under
            ProtectedRoute + PermissionRoute. Listed AFTER the AppLayout block
            so /pos/shifts and /pos/settings keep matching their in-shell
            routes above. */}
        <Route element={<PermissionRoute module="pos" />}>
          <Route path="/pos" element={withSuspense(PosTerminalPage)} />
        </Route>
      </Routes>
    </Router>
  );
};

import {
  BarChart2, PieChart, TrendingUp, Package, Users, Truck, Settings, AlertTriangle, ArrowRightLeft, Coins, Filter, Funnel,
  Calculator, Landmark, Clock, MoonStar, Percent, DollarSign, List, Diff, Factory, FileText, Warehouse, Receipt, BookOpen, Wallet,
} from 'lucide-react';
import type { ReportCatalogEntry, ReportSection } from './shared/types';

/**
 * Single source of truth for the reports hub. Replaces the previous flat
 * `reportModules` list with coherent `ReportSection` groups.
 */
export const REPORTS_CATALOG: ReportCatalogEntry[] = [
  // --- finance / core accounting ---
  { id: 'financial-overview', titleKey: 'accounting.balanceSheet.title', descriptionKey: 'reports.hub.financialOverview.desc', icon: BarChart2, section: 'finance', path: '/accounting/balance', color: 'from-indigo-600 to-indigo-700', bg: 'bg-indigo-50 dark:bg-indigo-900/20' },
  { id: 'trial-balance', titleKey: 'reports.tb.title', descriptionKey: 'reports.hub.trialBalance.desc', icon: Calculator, section: 'finance', path: '/reports/trial-balance', color: 'from-amber-600 to-amber-700', bg: 'bg-amber-50 dark:bg-amber-900/20' },
  { id: 'general-ledger', titleKey: 'reports.generalLedger.title', descriptionKey: 'reports.generalLedger.desc', icon: BookOpen, section: 'finance', path: '/reports/general-ledger', color: 'from-slate-600 to-slate-700', bg: 'bg-slate-50 dark:bg-slate-900/20' },
  { id: 'profit-analysis', titleKey: 'reports.profitAnalysis.title', descriptionKey: 'reports.hub.profitAnalysis.desc', icon: PieChart, section: 'finance', path: '/reports/profit-analysis', color: 'from-rose-600 to-rose-700', bg: 'bg-rose-50 dark:bg-rose-900/20' },
  { id: 'journal-detailed', titleKey: 'reports.journalDetailed.title', descriptionKey: 'reports.journalDetailed.desc', icon: BookOpen, section: 'finance', path: '/reports/journal-detailed', color: 'from-indigo-600 to-indigo-700', bg: 'bg-indigo-50 dark:bg-indigo-900/20' },
  { id: 'vouchers-detailed', titleKey: 'reports.voucherDetailed.title', descriptionKey: 'reports.voucherDetailed.desc', icon: Receipt, section: 'finance', path: '/reports/vouchers-detailed', color: 'from-teal-600 to-teal-700', bg: 'bg-teal-50 dark:bg-teal-900/20' },
  { id: 'cash-boxes-detailed', titleKey: 'reports.cashBoxDetailed.title', descriptionKey: 'reports.cashBoxDetailed.desc', icon: Wallet, section: 'finance', path: '/reports/cash-boxes-detailed', color: 'from-green-600 to-green-700', bg: 'bg-green-50 dark:bg-green-900/20' },
  { id: 'fixed-assets-depreciation', titleKey: 'reports.assetsDepr.title', descriptionKey: 'reports.hub.assetsDepr.desc', icon: Warehouse, section: 'finance', path: '/reports/fixed-assets-depreciation', color: 'from-indigo-600 to-indigo-700', bg: 'bg-indigo-50 dark:bg-indigo-900/20' },
  { id: 'customer-statement', titleKey: 'reports.customerStatement.title', descriptionKey: 'reports.hub.customerStatement.desc', icon: Users, section: 'finance', path: '/reports/customer-statement', color: 'from-emerald-600 to-emerald-700', bg: 'bg-emerald-50 dark:bg-emerald-900/20' },
  { id: 'supplier-statement', titleKey: 'reports.supplierStatement.title', descriptionKey: 'reports.hub.supplierStatement.desc', icon: Truck, section: 'finance', path: '/reports/supplier-statement', color: 'from-purple-600 to-purple-700', bg: 'bg-purple-50 dark:bg-purple-900/20' },
  // --- sales ---
  { id: 'sales-analysis', titleKey: 'reports.salesAnalysis.title', descriptionKey: 'reports.hub.salesAnalysis.desc', icon: TrendingUp, section: 'sales', path: '/reports/sales-analysis', color: 'from-blue-600 to-blue-700', bg: 'bg-blue-50 dark:bg-blue-900/20' },
  { id: 'sales-detailed', titleKey: 'reports.salesDetailed.title', descriptionKey: 'reports.salesDetailed.desc', icon: Receipt, section: 'sales', path: '/reports/sales-detailed', color: 'from-emerald-600 to-emerald-700', bg: 'bg-emerald-50 dark:bg-emerald-900/20' },
  { id: 'sales-commission', titleKey: 'reports.commission.title', descriptionKey: 'reports.hub.salesCommission.desc', icon: DollarSign, section: 'sales', path: '/reports/sales-commission', color: 'from-cyan-600 to-cyan-700', bg: 'bg-cyan-50 dark:bg-cyan-900/20' },
  { id: 'rep-performance', titleKey: 'reports.repPerf.title', descriptionKey: 'reports.hub.repPerformance.desc', icon: Percent, section: 'sales', path: '/reports/rep-performance', color: 'from-violet-600 to-violet-700', bg: 'bg-violet-50 dark:bg-violet-900/20' },
  // --- purchases ---
  { id: 'purchases-detailed', titleKey: 'reports.purchaseDetailed.title', descriptionKey: 'reports.purchaseDetailed.desc', icon: Receipt, section: 'purchases', path: '/reports/purchases-detailed', color: 'from-violet-600 to-violet-700', bg: 'bg-violet-50 dark:bg-violet-900/20' },
  // --- inventory ---
  { id: 'inventory-detailed', titleKey: 'reports.inventoryDetailed.title', descriptionKey: 'reports.inventoryDetailed.desc', icon: Package, section: 'inventory', path: '/reports/inventory-detailed', color: 'from-amber-600 to-amber-700', bg: 'bg-amber-50 dark:bg-amber-900/20' },
  { id: 'inventory-analysis', titleKey: 'reports.inventoryAnalysis.title', descriptionKey: 'reports.hub.inventoryAnalysis.desc', icon: Package, section: 'inventory', path: '/reports/inventory-analysis', color: 'from-amber-600 to-amber-700', bg: 'bg-amber-50 dark:bg-amber-900/20' },
  { id: 'low-stock-alert', titleKey: 'reports.lowStockAlert', descriptionKey: 'reports.hub.lowStockAlert.desc', icon: AlertTriangle, section: 'inventory', path: '/reports/low-stock-alert', color: 'from-orange-600 to-orange-700', bg: 'bg-orange-50 dark:bg-orange-900/20' },
  { id: 'stock-movement', titleKey: 'reports.stockMovement', descriptionKey: 'reports.hub.stockMovement.desc', icon: ArrowRightLeft, section: 'inventory', path: '/reports/stock-movement', color: 'from-teal-600 to-teal-700', bg: 'bg-teal-50 dark:bg-teal-900/20' },
  { id: 'stock-valuation', titleKey: 'reports.stockValuation', descriptionKey: 'reports.hub.stockValuation.desc', icon: Coins, section: 'inventory', path: '/reports/stock-valuation', color: 'from-cyan-600 to-cyan-700', bg: 'bg-cyan-50 dark:bg-cyan-900/20' },
  { id: 'inventory-item-ledger', titleKey: 'reports.inventoryLedger.title', descriptionKey: 'reports.hub.inventoryItemLedger.desc', icon: List, section: 'inventory', path: '/reports/inventory-item-ledger', color: 'from-teal-600 to-teal-700', bg: 'bg-teal-50 dark:bg-teal-900/20' },
  { id: 'stock-diff', titleKey: 'reports.stockDiff.title', descriptionKey: 'reports.hub.stockDiff.desc', icon: Diff, section: 'inventory', path: '/reports/stock-diff', color: 'from-orange-600 to-orange-700', bg: 'bg-orange-50 dark:bg-orange-900/20' },
  // --- manufacturing ---
  { id: 'manufacturing-variance', titleKey: 'reports.mfgVariance.title', descriptionKey: 'reports.hub.mfgVariance.desc', icon: Factory, section: 'manufacturing', path: '/reports/manufacturing-variance', color: 'from-rose-600 to-rose-700', bg: 'bg-rose-50 dark:bg-rose-900/20' },
  { id: 'production-cost', titleKey: 'reports.prodCost.title', descriptionKey: 'reports.hub.prodCost.desc', icon: Coins, section: 'manufacturing', path: '/reports/production-cost', color: 'from-emerald-600 to-emerald-700', bg: 'bg-emerald-50 dark:bg-emerald-900/20' },
  // --- hr ---
  { id: 'payroll', titleKey: 'reports.payroll.title', descriptionKey: 'reports.hub.payroll.desc', icon: Landmark, section: 'hr', path: '/reports/payroll', color: 'from-fuchsia-600 to-fuchsia-700', bg: 'bg-fuchsia-50 dark:bg-fuchsia-900/20' },
  { id: 'attendance', titleKey: 'reports.attendance.title', descriptionKey: 'reports.hub.attendance.desc', icon: Clock, section: 'hr', path: '/reports/attendance', color: 'from-rose-600 to-rose-700', bg: 'bg-rose-50 dark:bg-rose-900/20' },
  { id: 'end-of-service', titleKey: 'reports.eos.title', descriptionKey: 'reports.hub.endOfService.desc', icon: MoonStar, section: 'hr', path: '/reports/end-of-service', color: 'from-indigo-600 to-indigo-700', bg: 'bg-indigo-50 dark:bg-indigo-900/20' },
  // --- crm ---
  { id: 'lead-conversion', titleKey: 'reports.leadConversion', descriptionKey: 'reports.hub.leadConversion.desc', icon: Filter, section: 'crm', path: '/reports/lead-conversion', color: 'from-violet-600 to-violet-700', bg: 'bg-violet-50 dark:bg-violet-900/20' },
  { id: 'opportunity-pipeline', titleKey: 'reports.opportunityPipeline', descriptionKey: 'reports.hub.opportunityPipeline.desc', icon: Funnel, section: 'crm', path: '/reports/opportunity-pipeline', color: 'from-pink-600 to-pink-700', bg: 'bg-pink-50 dark:bg-pink-900/20' },
  // --- documents / misc ---
  { id: 'doc-invoices', titleKey: 'reports.docDetails.title', descriptionKey: 'reports.hub.docDetails.desc', icon: FileText, section: 'legal', path: '/reports/doc-invoices', color: 'from-slate-600 to-slate-700', bg: 'bg-slate-100 dark:bg-slate-800' },
  { id: 'custom-builder', titleKey: 'reports.customReportBuilder.title', descriptionKey: 'reports.hub.customReportBuilder.desc', icon: Settings, section: 'legal', path: '/reports/custom-builder', color: 'from-slate-600 to-slate-700', bg: 'bg-slate-100 dark:bg-slate-800' },
  { id: 'analytics-explorer', titleKey: 'reports.analytics.title', descriptionKey: 'reports.analytics.subtitle', icon: Filter, section: 'finance', path: '/reports/analytics-explorer', color: 'from-cyan-600 to-cyan-700', bg: 'bg-cyan-50 dark:bg-cyan-900/20' },
];

export const REPORT_SECTION_ORDER: ReportSection[] = ['finance', 'sales', 'purchases', 'inventory', 'manufacturing', 'hr', 'crm', 'legal'];

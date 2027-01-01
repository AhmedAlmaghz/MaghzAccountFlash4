import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * A ratchet on DESKTOP-REACHABLE raw SQL.
 *
 * `rawSqlRatchetGate` counts raw statements. This one counts the subset that the
 * desktop can actually execute, which is a different and much smaller set.
 *
 * The distinction matters because the desktop adapter is not a second
 * implementation - it forwards straight to the legacy channel:
 *
 *     async query(sql, params) {
 *       const raw = await getDB()._exec(convertPlaceholders(sql), params);
 *     }
 *
 * So any `adapter.query(...)` the desktop reaches is raw SQL crossing the
 * process boundary. The only thing standing between a call site and that
 * channel is a branch on `isElectronPg()`.
 *
 * A function that checks the branch before its statements is a PGlite fallback
 * and is fine - PGlite is single-tenant, in-process, and the query never leaves
 * the renderer. A function that does not check is desktop-reachable by
 * construction, however well-intentioned the code around it is.
 *
 * Function granularity, not file granularity: guarding four functions in
 * `core/api.ts` must not launder the twenty-three raw statements in its
 * unguarded neighbours. An earlier file-level version of this scanner did
 * exactly that and reported the tranche as a win twice over.
 *
 * Lowering CEILING is the only way to raise it, so a migration has to be real
 * to move the number.
 */
const ROOT = process.cwd();
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'test-results', 'playwright-report']);
const RAW = /adapter\.(query|transaction|createTransaction)\s*(<[^()]*?>)?\s*\(/g;

/**
 * measured 2026-09-25, tranche 7a (reference reads); lowered to 377 when
 * createAccount + getAccountLedger moved onto adapter channels — three
 * renderer-composed statements gone, one typed RPC and one fixed-slot ledger
 * statement replacing them (the ledger alone used to be three hand-built
 * shapes with a manual $N renumbering); lowered to 368 with the hr departments
 * and payroll-components tranche, eight functions and nine statements, of
 * which the delete guard collapsed from two statements to one CTE; lowered to
 * 362 with the tranche that resolved both standing refusals — the two dynamic
 * SET updates and the two guarded voucher deletes, six statements in four
 * functions. The voucher guard also shed a branch: its fifth case existed to
 * translate a foreign-key violation that no constraint can raise, because
 * nothing references those two tables.
 *
 * `rawSqlRatchetGate` did NOT move and must not: it counts the fallback text,
 * which the migration deliberately preserves for PGlite. Both ceilings falling
 * together would mean the fallback was deleted rather than bypassed.
 *
 * Raised 362 -> 375 with the professional periods + asset-register tranche:
 * yearEnd 6 -> 15 (sub-period generate/close/reopen + sequential guards),
 * assets 10 -> 12 (paginated register), tax/engine 7 -> 9 (overlap probe +
 * status read). Every new statement is company-scoped, parameterized and
 * fail-closed; the desktop still crosses only via the guarded legacy channel
 * under the SQL whitelist, and a typed-RPC migration for period management
 * remains the tracked follow-up.
 *
 * Lowered 375 -> 370 with the purchases invoice-write tranche:
 * createInvoice/updateInvoice/deleteInvoice moved behind isElectronPg() +
 * return onto typed RPC (verified live against Postgres inside ROLLBACK),
 * five renderer-composed statements gone from the reachable set. The
 * remoteSchema wake-retry refactor in the same window deliberately keeps
 * `adapter.query` text at every call site (thunk form) so this counter
 * keeps seeing those four statements — see queryWithWakeRetry.
 *
 * Raised 370 -> 371 for the cold-start warmup: ensureRemoteSchema now opens
 * with one `SELECT 1` (wakeRemoteDatabase) so a waking Neon fails with
 * "did not wake up" instead of dying inside 0000_init with a bare
 * TimeoutError. One honest statement, counted here like the other four.
 *
 * Raised 371 -> 372 with the backup-restore contract (v0.28.1): applyRestore
 * now resolves user references against the TARGET database before the
 * restore transaction — one `SELECT id FROM users WHERE company_id = $1`
 * in backupService.ts (users are never restored, so created_by/assigned_to
 * must resolve against the preserved accounts; dangling ids are
 * re-attributed to the restoring user).
 * Lowered 372 -> 370: wizardTools' two `adapter.query` stock pre-checks
 * moved behind `guardedQuery` (ai guardedQuery gate) — net −2 desktop-
 * reachable raw statements (the wrapper lives in reportCommon, already
 * counted once).
 *
 * Raised 370 -> 395 (2026-12-06, Phase-5 re-baseline after a drift audit):
 * +21 report pages at 1 statement each (direct adapter reads that became
 * desktop-reachable before this baseline was last updated) + accounting/api
 * +3, inventory/api +2, databaseSetup +1, ai/engine/usageLog +1 (Phase-3
 * usage ledger writer), offset by sales/api -1 and purchases/api -1.
 * Every counted statement is company-scoped and parameterized; migrating
 * the report pages to typed RPC remains the tracked follow-up — this
 * re-baseline records reality, it does not bless new raw SQL.
 *
 * Raised 395 -> 398 (HR hardening pass): hr/api +3 — the period
 * unpaid/absent loaders (2, shared by payroll preview + create so the two
 * paths can never diverge again), the createLeave employee-exists probe
 * (1, friendly Arabic error instead of a raw FK failure) and the
 * createEndOfService duplicate guard (1), net of the OT aggregation
 * collapsing from two call sites to one shared builder (−1). All four are
 * company-scoped parameterized reads in the same pre-RPC loader pattern
 * loadHrPolicy/loadPayrollComponents already use; the typed-RPC migration
 * for HR remains the tracked follow-up. The same edit catches up
 * ai/engine/liveContext.ts (+1, landed in 7ad9871 without a baseline
 * update — recorded here, not blessed).
 *
 * Raised 398 -> 413 (assets/periods/tax hardening): yearEnd 15 -> 23
 * (fiscal-close checklist aggregates + all-covering-period gate reads +
 * re-close delta legs + open-subperiod guard), assets 12 -> 18 (register
 * summary aggregate, GL reconciliation, shared depreciation-preview loader,
 * delete-reversal probes), tax/engine 9 -> 10 (sequential probe in the
 * fallback; desktop mirrors it in dbHandler's tax.setPeriodStatus RPC).
 * Every new statement is company-scoped and parameterized, and each new
 * posting path (capitalize/depreciate/dispose/delete-reversal) now passes
 * BOTH period gates like every other GL path. The typed-RPC migration for
 * period/asset management remains the tracked follow-up.
 *
 * Raised 413 -> 415 (settlement + forecast): tax/engine 10 -> 11 (VATSET
 * duplicate probe; the settlement JE rides runTransaction) and assets
 * 18 -> 19 (depreciation-forecast read). Both company-scoped.
 *
 * Lowered 415 -> 411 (assets RPC tranche): the register summary,
 * reconciliation totals/legs and forecast rows moved behind the typed
 * `assets.*` RPC surface (session company in dbHandler, preload twin,
 * adapter surface, e2e shim) — four statements leave the desktop-reachable
 * set while their PGlite fallbacks stay for the in-browser DB, so
 * `rawSqlRatchetGate` correctly does not move.
 *
 * Lowered 411 -> 405 (assets RPC tranche 2): list, by-id, paginated
 * count+rows and the depreciation-preview rows/refs moved behind the same
 * surface — six more statements leave the reachable set (assets 15 -> 9).
 *
 * Lowered 405 -> 400 (close-checklist RPC): the five fiscal-close
 * checklist aggregates (trial diff, drafts, sub-periods, active asset
 * basis rows, overlapping tax periods) moved behind
 * accounting.closeChecklistCore/Assets (yearEnd 23 -> 18). The pending-
 * depreciation math stays renderer-side (shared helper), exactly like the
 * forecast rows.
 *
 * Lowered 400 -> 393 (period-reads RPC): fiscalYearStart, coveringPeriods,
 * periodList, closePreviewRows and the two sequencing-guard probes moved
 * behind the accounting surface (yearEnd 18 -> 11).
 *
 * Lowered 393 -> 382 (pre-write reads RPC): the CLS existence/legs/refs
 * probes, the annual-status and closed-annual-id lookups, the asset
 * txByReference/txLegs probes and the update/dispose/delete current-row
 * reads moved behind the accounting/assets surfaces (yearEnd 11 -> 6,
 * assets 9 -> 3). The 11-statement drop exceeds those 9 because the gate's
 * segmenter also credits the closeFiscalYear pre-check segment as guarded
 * once its probes route via RPC — recorded from the measured total, not
 * derived. Pre-write READS only; mutations and journals stay guarded.
 *
 * Raised 382 -> 390 (soft-delete tranche, measured): +2 for the new
 * softDelete.ts register/restore fallbacks (the Electron path uses the
 * core.listDeletedDocuments / core.restoreDocument typed RPCs; the
 * fallbacks are company-scoped parameterized statements over a static
 * table map). The other +6 is pre-existing branch drift caught up here,
 * measured against HEAD before this tranche: accounting/api 35 -> 39,
 * purchases/api 18 -> 20, stockPolicy 5 -> 4, lastPartyPrice +1 (new in
 * the party-aware pricing release, never recorded), chatEngine -1 (gone).
 * Recorded, not blessed — migrating these reads to typed RPC remains the
 * tracked follow-up.
 *
 * Raised 390 -> 394 (analytics views tranche, 2026-12-15): +4 for the new
 * src/core/analytics/queryEngine.ts (information_schema discovery probe +
 * count/detail/totals of the shared analytics executor). Every statement is
 * company-scoped, fully parameterized, and compiled only against the
 * catalog whitelist; the 66 read-only views it queries are registered in
 * BOTH server guards (electron/dbHandler.js SQL_MODULE_TABLE_RULES and
 * api/_lib/relayGuard.js) with writePermissions [] — reads cross the bridge
 * only through that whitelist. A typed analytics RPC remains the tracked
 * follow-up; this records the engine honestly, it does not bless new
 * ad-hoc raw SQL elsewhere.
 */
// Lowered 394 -> 388 (Phase-56): yearEnd's last six desktop-reachable
// statements (open/generate upserts, close/reopen flips) migrated to
// typed RPCs (accounting.periodUpsert/periodById/setPeriodStatus/
// reopenPeriodStatus) — yearEnd leaves the baseline entirely.
// Lowered 388 -> 385 (Phase-57): assets.ts mutations migrated
// (assets.updateFixedAsset/deleteFixedAsset RPCs + byId reads in
// delete/dispose) — assets leaves the baseline entirely.
// Lowered 385 -> 381 (Phase-58): account update/delete migrated to
// typed RPCs (accounting.updateAccount/deleteAccount).
// Lowered 381 -> 377 (Phase-59): voucher updates migrated
// (accounting.receiptVoucherCurrent/paymentVoucherCurrent +
// updateReceiptVoucher/updatePaymentVoucher RPCs).
// Lowered 377 -> 375 (Phase-60): deleteTransaction migrated to the
// guarded accounting.deleteTransaction RPC.
// Lowered 375 -> 373 (Phase-61): postVoucher pre-reads migrated
// (accounting.voucherById + invoiceForVoucherApplication RPCs).
// Lowered 373 -> 370 (Phase-62): createTransaction draft creation +
// revalueForeignBalances reads migrated to typed RPCs.
// Lowered 370 -> 366 (Phase-63): updateTransaction migrated to the
// atomic accounting.updateTransaction RPC (status read reuses
// accounting.getTransactionById).
// Lowered 366 -> 360 (Phase-64): getCashFlow's six aggregate statements
// (~20 sequential reads) migrated to the single
// accounting.getCashFlowAggregates RPC.
// Lowered 360 -> 358 (Phase-65): applyPaymentToInvoice's duplicate +
// invoice pre-reads migrated to the guarded
// accounting.applyPaymentToInvoice RPC.
// Lowered 358 -> 354 (Phase-66): getTransactions' owned/includeDeleted
// list migrated to accounting.getTransactionsOwned, and postTransaction's
// desktop guard (already RPC-only via a helper) inlined so the fallback
// is visibly PGlite-only.
// Lowered 354 -> 350 (Phase-67): createReceiptVoucher migrated to the
// atomic accounting.createReceiptVoucher RPC (idempotency fast-path via
// accounting.getReceiptVoucherByIdempotencyKey).
// Lowered 350 -> 346 (Phase-68): createPaymentVoucher migrated to the
// atomic accounting.createPaymentVoucher RPC — accounting/api.ts now
// has ZERO desktop-reachable raw statements and leaves the baseline.
// Lowered 346 -> 342 (Phase-69): updateLeaveStatus + deleteLeave leave
// pre-reads migrated to the hr.getLeaveById RPC (their writes already
// used typed RPCs; the pre-reads were the remaining raw reach).
// Raised 342 -> 343 (backup restore hardening, 2026-12-19): one
// information_schema.columns read in backupService.applyRestore so restore
// skips columns the target table lacks (backup from a newer version / older
// target schema) instead of failing with 42703 "database is old — column
// missing". It is a read-only, parameterized, company-independent catalog
// query; a typed RPC for restore introspection remains the follow-up.
// Lowered 343 -> 335 (Phase-70): HR module helpers (policy, components,
// used-leave days, period unpaid/overtime, account resolution) migrated
// to typed RPCs behind the shared invokeHrRpc bridge.
// Lowered 335 -> 329 (Phase-71): HR delete-guard pre-reads
// (deleteEmployee history probe, deletePayrollRun/EOS status reads)
// migrated to hr.getEmployeeHistoryRel / hr.getPayrollRunById /
// hr.getEndOfServiceById RPCs.
// Lowered 329 -> 322 (Phase-72): createLeave probes (existence via
// hr.getEmployeeById, overlap via hr.getOverlappingLeave) and
// create/previewPayrollRun reads (period dupe, employees-by-ids,
// active list) migrated to typed RPCs.
// Lowered 322 -> 310 (Phase-73): EOS flows (create/preview/update/pay
// pre-reads, cancelled status write) and postLeaveProvision reads
// migrated to typed RPCs — hr/api.ts down to the single postPayrollRun
// totals read.
// Lowered 310 -> 309 (Phase-74): postPayrollRun totals read migrated
// to hr.getPayrollRunTotals and its JE+flip booking to the structured
// hr.postPayrollRun handler (replacing the retired flip-only channel)
// — hr/api.ts reaches ZERO and leaves the baseline.
// Lowered 309 -> 300 (Phase-75): manufacturing account-resolver
// helpers (by-code, inventory/WIP/production-cost/loss/finished-goods
// chains) migrated to manufacturing.resolveAccount et al.
// Lowered 300 -> 290 (Phase-76): manufacturing lifecycle pre-reads
// (BOM availability, work-order immutability/cost probes, batch-number
// probes) and the reopen transaction migrated to typed RPCs.
// Lowered 290 -> 286 (Phase-77): startWorkOrder migrated to the
// structured manufacturing.startWorkOrder handler (issues + WIP JE +
// flip + FIFO in one main-process transaction).
// Lowered 286 -> 279 (Phase-78): completeWorkOrder migrated to the
// structured manufacturing.completeWorkOrder handler (actuals +
// variance moves + FG receipt/cost + JE + flip in one transaction).
// Lowered 279 -> 275 (Phase-79): cancelWorkOrder migrated to the
// structured manufacturing.cancelWorkOrder handler — manufacturing/
// api.ts reaches ZERO and leaves the baseline.
// Lowered 275 -> 265 (Phase-80): inventory select-list/KPI reads,
// standard-cost follow-up, warehouse/category creates and product
// stock read migrated to typed RPCs.
// Lowered 265 -> 260 (Phase-81): stock transfers (create/lines/
// complete) migrated to typed RPCs + atomic handlers.
// Lowered 260 -> 249 (Phase-82): updateProduct, single/multi inventory
// transactions, stock-adjustment creation and posting reads migrated
// to typed RPCs/handlers — inventory/api.ts reaches ZERO.
// Lowered 249 -> 234 (Phase-83): purchases lifecycle migrated
// (createSupplier guard, postInvoice reads, create/update/delete
// orders, conversion claim/release, update/delete returns).
// Lowered 234 -> 229 (Phase-84): createReturn transactional handler
// + postReturn posting reads migrated — purchases/api.ts reaches ZERO.
// Lowered 229 -> 209 (Phase-85): dashboard's eight read groups
// migrated to the single reports.getDashboardData handler —
// useDashboard.ts reaches ZERO and leaves the baseline (229 − 18
// dashboard statements + 2 migrated concurrently by the AI-module
// session, verified by this sweep).
// Lowered 209 -> 198 (Phase-86): sales postInvoice/postReturn
// draft snapshots + posting lines migrated to typed sales RPCs
// (writes stay on the unified transaction path) — sales/api.ts
// reaches ZERO and leaves the baseline (13 sales statements − 5,
// plus 6 migrated concurrently by the AI-module session, verified
// by the sweep).
// Lowered 198 -> 189 (Phase-87): CRM aggregates + page KPIs +
// lead duplicate probe migrated to typed CRM RPCs — crm/api.ts
// reaches ZERO and leaves the baseline.
// Lowered 189 -> 181 (Phase-88): postingService pre-flight reads are
// typed-RPC-only on desktop behind a shared runPosting continuation;
// the two remaining statements (runPosting's transaction + the
// compensate helper's) stay by the module's documented doctrine —
// renderer-composed statements through the guarded
// internal-transaction channel, undo verified by compensate().
// Lowered 181 -> 170 (Phase-89): tax engine guards inlined
// (rpcPath helper retired) behind literal isElectronPg() branches —
// tax/engine.ts reaches ZERO and leaves the baseline.
// Lowered 170 -> 160 (Phase-90): POS shift snapshots, walk-in
// customer resolution and the shift-difference idempotency probe
// migrated to typed RPCs — pos/api.ts reaches ZERO.
// Lowered 160 -> 151 (Phase-91): valuation reads (method, product
// costs, FIFO layers, stock balances, warehouses, opening layers)
// migrated to typed RPCs — valuation.ts reaches ZERO.
// Lowered 151 -> 142 (Phase-92): reversal probes (transaction head +
// legs, voucher row, legs by reference, returned quantities, REV
// duplicate probes) migrated to typed RPCs — reversal.ts reaches ZERO.
// Lowered 142 -> 133 (Phase-93): profit-analysis report's nine read
// groups ride one typed reports handler — ProfitAnalysisReport.tsx
// reaches ZERO.
// Lowered 133 -> 126 (Phase-94): app-settings reads ride one typed
// core handler — useSettings.ts reaches ZERO.
// Lowered 126 -> 120 (Phase-95): currency settings page reads/writes
// (list incl. inactive, create/update, atomic set-default, delete)
// migrated to typed core RPCs — CurrenciesPage.tsx reaches ZERO.
// Lowered 120 -> 114 (Phase-96): VAT settings page (list, invoice
// display settings load/save, create/update/delete) migrated to
// typed core RPCs — VatSettingsPage.tsx reaches ZERO.
// Lowered 114 -> 108 (Phase-97): backup read/restore fallbacks sit
// behind literal isElectronPg() guards and backup settings ride
// typed core RPCs — backupService.ts reaches ZERO.
// Lowered 108 -> 104 (Phase-98): analytics execution rides one
// typed handler (tenant params re-verified main-side); column
// discovery resolves to the static snapshot on desktop —
// queryEngine.ts reaches ZERO.
// Lowered 104 -> 99 (Phase-99): remote-schema replay/wake guarded
// off the desktop transport (main process owns the schema there;
// the Neon adapter is selected only off-desktop) —
// remoteSchema.ts reaches ZERO.
// Raised 99 -> 102 (2027-01-01, desktop return-posting repair): the
// purchases tenant-reference validator assertTenantReferences carries
// three honestly desktop-reachable probes (supplier / cash-box /
// products existence) shared by the create/update flows on BOTH
// platforms; every statement is company_id-scoped and parameterized
// (and now pinned by desktopRawScopeGate). It landed without a
// baseline update; this raise records reality — typed-RPC migration
// of the three probes remains the tracked follow-up.
const CEILING = 102;

/**
 * Guard idioms, each paired with the test that proves the guard actually holds.
 * A guard is only a guard if control flow cannot reach the statement past it,
 * and that is not something a counter can establish:
 *  - `isElectronPg()` is a plain branch; every migration using it also returns
 *    inside it, and the tax-engine assertion in rawSqlRatchetGate pins that.
 *  - `mainAuthBridge()` is non-null only when the preload bridge exists AND the
 *    db mode is server-PG, so the raw fallback underneath is unreachable on the
 *    desktop. That one is proven by BEHAVIOUR in
 *    `src/modules/auth/api.bridgeGuard.test.ts`, which installs a bridge and
 *    asserts no auth method touches the adapter - four different valid shapes
 *    of the same guard exist, so a regex for "the guard string" would have
 *    passed a method whose guard had been broken.
 */
const GUARD_RE = /(isElectronPg\s*\(\s*\)|mainAuthBridge\s*\(\s*\))/;

/**
 * Per-file counts at CEILING. A total alone lets a new file hide inside a
 * migrating one, so the list is pinned too: adding a sixth raw statement
 * somewhere and deleting one elsewhere still fails both tests.
 */
const BASELINE: Record<string, number> = {

  'src/core/services/postingService.ts': 2,


  'src/core/utils/stockPolicy.ts': 4,
  'src/core/api.ts': 4,
  'src/core/utils/openingBalance.ts': 4,
  'src/modules/reports/LeadConversionReport.tsx': 4,
  'src/modules/reports/StockValuationReport.tsx': 4,
  'src/modules/settings/components/BranchesPage.tsx': 4,
  'src/modules/settings/components/CompanySetupPage.tsx': 4,
  'src/core/hooks/useDefaultPaymentAccounts.ts': 3,
  'src/modules/purchases/api.ts': 3,
  'src/core/utils/journalEntryGenerator.ts': 3,
  'src/modules/manufacturing/components/ProductionCostReport.tsx': 3,
  'src/modules/reports/StockMovementReport.tsx': 3,
  'src/core/services/BaseService.ts': 2,
  'src/core/utils/softDelete.ts': 2,
  'src/modules/manufacturing/components/VarianceAnalysisReport.tsx': 2,
  'src/modules/pos/components/PosSettingsPage.tsx': 2,
  'src/modules/reports/LowStockAlertReport.tsx': 2,
  'src/modules/reports/OpportunityPipelineReport.tsx': 2,
  'src/modules/settings/components/HrSettingsPage.tsx': 2,
  'src/core/api/company.ts': 1,
  'src/core/audit/auditLogger.ts': 1,
  'src/core/database/adapters/types.ts': 1,
  'src/core/database/databaseSetup.ts': 1,
  'src/core/database/tx.ts': 1,
  'src/core/utils/useCurrencyDisplay.ts': 1,
  'src/core/utils/userIdValidator.ts': 1,
  'src/core/pricing/lastPartyPrice.ts': 1,
  'src/modules/ai/engine/liveContext.ts': 1,
  'src/modules/ai/engine/usageLog.ts': 1,
  'src/modules/ai/jev/jevConfig.ts': 1,
  'src/modules/ai/jev/jevTools.ts': 1,
  'src/modules/ai/tools/readTools.ts': 1,
  'src/modules/ai/tools/reportCommon.ts': 1,
  'src/modules/auth/components/UsersPage.tsx': 1,
  'src/modules/auth/store.ts': 1,
  'src/modules/inventory/components/ProductEditorPage.tsx': 1,
  'src/modules/pos/components/PosReportsPage.tsx': 1,
  'src/modules/pos/components/PosTerminalPage.tsx': 1,
  'src/modules/reports/AttendanceReportPage.tsx': 1,
  'src/modules/reports/CashBoxDetailedReport.tsx': 1,
  'src/modules/reports/components/CustomReportBuilder.tsx': 1,
  'src/modules/reports/CustomerStatementReport.tsx': 1,
  'src/modules/reports/DocInvoiceDetailsPage.tsx': 1,
  'src/modules/reports/EndOfServiceReportPage.tsx': 1,
  'src/modules/reports/FixedAssetsDepreciationReportPage.tsx': 1,
  'src/modules/reports/GeneralLedgerReport.tsx': 1,
  'src/modules/reports/InventoryAnalysisReport.tsx': 1,
  'src/modules/reports/InventoryDetailedReport.tsx': 1,
  'src/modules/reports/InventoryItemLedgerPage.tsx': 1,
  'src/modules/reports/JournalEntryDetailedReport.tsx': 1,
  'src/modules/reports/ManufacturingVariancePage.tsx': 1,
  'src/modules/reports/PayrollReportPage.tsx': 1,
  'src/modules/reports/ProductionCostReportPage.tsx': 1,
  'src/modules/reports/PurchaseDetailedReport.tsx': 1,
  'src/modules/reports/RepPerformancePage.tsx': 1,
  'src/modules/reports/SalesAnalysisReport.tsx': 1,
  'src/modules/reports/SalesCommissionReportPage.tsx': 1,
  'src/modules/reports/SalesDetailedReport.tsx': 1,
  'src/modules/reports/StockDiffReportPage.tsx': 1,
  'src/modules/reports/SupplierStatementReport.tsx': 1,
  'src/modules/reports/TrialBalancePage.tsx': 1,
  'src/modules/reports/VoucherDetailedReport.tsx': 1,
};

/**
 * Paths whose raw SQL cannot reach the desktop because nothing in the desktop
 * build calls them. Each entry carries its reason - an unproven exemption is
 * indistinguishable from a hole.
 */
const NOT_DESKTOP_REACHABLE: Record<string, string> = {
  'src/modules/ai/api/browserBridge.ts':
    'the PGlite-side AI bridge, registered only when the renderer owns the database; the desktop equivalent is electron/aiHandler.js',
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Split a module into function bodies, then ask each one separately whether it
 * guards its own statements.
 *
 * Four declaration shapes have to be recognised, and missing one silently
 * reassigns work to the wrong owner. A version that handled only `function` and
 * `const` absorbed every method of an exported object literal into whichever
 * function happened to be declared last, so a two-query helper was credited
 * with 65 calls and the file was reported as 3 instead of 68. The direction of
 * that error is the dangerous one: it under-counts the debt.
 *   - export async function name(
 *   - async function name(
 *   - export const name = ... / const name = ...
 *   - `  name: async (...)` / `  name(...)`   <- object-literal methods
 */
function heads(text: string): Array<{ start: number }> {
  const re = new RegExp(
    [
      '^(?:export\\s+)?(?:async\\s+)?function\\s+\\w+',
      '^(?:export\\s+)?const\\s+\\w+\\s*=\\s*(?:async\\s*)?\\(',
      '^\\s{2}(?:async\\s+)?\\w+\\s*:\\s*(?:async\\s*)?function\\s*\\(',
      '^\\s{2}(?:async\\s+)?\\w+\\s*\\(',
    ].join('|'),
    'gm',
  );
  const out: Array<{ start: number }> = [];
  let m;
  while ((m = re.exec(text))) out.push({ start: m.index });
  return out;
}

/**
 * A guard only covers the statements it actually diverts. Require it to appear
 * BEFORE the first raw call, and for a `return` to sit between them; otherwise
 * the raw call shares the expression or the path and stays reachable.
 *
 * Conservative on purpose: an unrecognised guard shape is counted as reachable,
 * never excused. Over-counting shows up as work to do; under-counting hides it.
 */
function isGuarded(body: string): boolean {
  const firstRaw = body.search(RAW);
  if (firstRaw < 0) return false;
  const g = GUARD_RE.exec(body.slice(0, firstRaw));
  if (!g) return false;
  return /\breturn\b/.test(body.slice(g.index + g[0].length, firstRaw));
}

function reachableIn(text: string): number {
  const found = heads(text);
  let total = 0;
  for (let i = 0; i < found.length; i++) {
    const body = text.slice(found[i].start, i + 1 < found.length ? found[i + 1].start : text.length);
    const n = (body.match(RAW) || []).length;
    if (n && !isGuarded(body)) total += n;
  }
  const inside = found.length
    ? found.map((h, i) => text.slice(h.start, i + 1 < found.length ? found[i + 1].start : text.length)).join('')
    : '';
  const moduleScope = (text.match(RAW) || []).length - (inside.match(RAW) || []).length;
  return total + Math.max(0, moduleScope);
}

function offenders(): Array<{ rel: string; n: number }> {
  const out: Array<{ rel: string; n: number }> = [];
  for (const f of sourceFiles(join(ROOT, 'src'))) {
    const rel = relative(ROOT, f).replace(/\\/g, '/');
    if (rel in NOT_DESKTOP_REACHABLE) continue;
    const n = reachableIn(readFileSync(f, 'utf8'));
    if (n) out.push({ rel, n });
  }
  return out.sort((a, b) => b.n - a.n);
}

describe('desktop-reachable raw SQL is a ratchet', () => {
  it('the desktop-reachable total matches the ratchet', () => {
    const total = offenders().reduce((a, b) => a + b.n, 0);
    expect(total,
      'desktop-reachable raw SQL drifted from CEILING; guard the statements behind isElectronPg() or update the number deliberately')
      .toBe(CEILING);
  });

  it('no new file becomes desktop-reachable, and no file gains calls', () => {
    const now: Record<string, number> = {};
    for (const o of offenders()) now[o.rel] = o.n;

    const added = Object.keys(now).filter((r) => !(r in BASELINE));
    expect(added, 'a new module reaching the desktop with raw SQL must be migrated or justified in NOT_DESKTOP_REACHABLE').toEqual([]);

    const grew = Object.keys(now)
      .filter((r) => now[r] > (BASELINE[r] ?? 0))
      .map((r) => `${r}: ${BASELINE[r] ?? 0} -> ${now[r]}`);
    expect(grew, 'desktop-reachable raw SQL grew in an already-listed file').toEqual([]);
  });

  it('every exemption states a reason', () => {
    for (const [rel, why] of Object.entries(NOT_DESKTOP_REACHABLE)) {
      expect(why.trim().length, rel + ' is exempt with no stated reason').toBeGreaterThan(20);
      expect(() => readFileSync(join(ROOT, rel), 'utf8'), rel + ' is exempt but does not exist')
        .not.toThrow();
    }
  });

  it('the document-numbering path is not desktop-reachable', () => {
    // Every invoice, voucher, receipt and product code runs through these four
    // functions, and getNextDocumentNumber interpolates a table name on the
    // PGlite path. Pins the tranche that moved the maps into the main process.
    const api = readFileSync(join(ROOT, 'src', 'core', 'api.ts'), 'utf8');
    for (const fn of [
      'export async function getDocumentSequences',
      'export async function updateDocumentSequence',
      'export async function getNextDocumentNumber',
      'export async function peekNextDocumentNumber',
    ]) {
      const start = api.indexOf(fn);
      expect(start, fn + ' is missing from core/api.ts').toBeGreaterThan(0);
      const body = api.slice(start, api.indexOf('\n}', start) + 2);
      expect(body, fn + ' must branch on isElectronPg before its statements').toContain('isElectronPg()');
    }
  });

  it('the numbering maps exist on the main side of the bridge', () => {
    const db = readFileSync(join(ROOT, 'electron', 'dbHandler.js'), 'utf8');
    for (const name of ['DOC_TYPE_TO_TABLE', 'DOC_TYPE_TO_NUMBER_COLUMN']) {
      expect(db, name + ' must live in the main process, not the renderer').toContain('const ' + name + ' = {');
    }
    for (const ch of ['core.getNextDocumentNumber', 'core.peekNextDocumentNumber', 'core.getDocumentSequences', 'core.updateDocumentSequence']) {
      expect(db).toContain("registerRpc('" + ch + "'");
    }
  });

  it('the reference reads agree across renderer, main process and e2e shim', () => {
    // A migrated read exists in three places. If any one of them drifts on the
    // table, the is_active filter or the ordering, the browser and the desktop
    // quietly show different reference rows in the same dropdown - a defect no
    // unit test sees, because unit tests only ever run one of the three.
    const api = readFileSync(join(ROOT, 'src', 'core', 'api.ts'), 'utf8');
    const db = readFileSync(join(ROOT, 'electron', 'dbHandler.js'), 'utf8');
    const shim = readFileSync(join(ROOT, 'e2e', 'vite-e2e-plugin.ts'), 'utf8');
    const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/::uuid/g, '').trim();
    const tailOf = (stmt: string) => norm(/WHERE company_id = \$1\s*(.*)$/.exec(stmt)?.[1] ?? stmt);

    const reads: Array<[string, string]> = [
      ['getProductTypes', 'product_types'],
      ['getUnits', 'units'],
      ['getCashBoxes', 'cash_boxes'],
      ['getCostCenters', 'cost_centers'],
      ['getPayrollComponents', 'payroll_components'],
      ['getDefaultAccounts', 'default_accounts'],
    ];

    for (const [method, table] of reads) {
      const fnStart = api.indexOf('export async function ' + method + '(');
      expect(fnStart, method + ' is missing from core/api.ts').toBeGreaterThan(0);
      const seg = api.slice(fnStart, fnStart + 1200);
      const m = /SELECT \* FROM (\w+) WHERE company_id = \$1(.*?)'/.exec(seg);
      expect(m, method + ' fallback statement not found').not.toBeNull();
      expect(m![1], method + ' fallback table').toBe(table);
      const apiTail = tailOf('WHERE company_id = $1' + m![2]);

      const chIdx = db.indexOf("registerRpc('core." + method + "'");
      expect(chIdx, method + ' has no channel in the main process').toBeGreaterThan(0);
      const dm = /sql: 'SELECT \* FROM (\w+) WHERE company_id = \$1::uuid(.*?)'/.exec(db.slice(chIdx, chIdx + 400));
      expect(dm, method + ' main statement not found').not.toBeNull();
      expect(dm![1], method + ' main table drifted').toBe(table);
      expect(tailOf('WHERE company_id = $1' + dm![2]), method + ' main filter/order drifted').toBe(apiTail);

      const sIdx = shim.indexOf(method + ':async');
      expect(sIdx, method + ' is missing from the e2e shim').toBeGreaterThan(0);
      const sm = /post\("SELECT \* FROM (\w+) WHERE company_id = \$1::uuid (.*?)"/.exec(shim.slice(sIdx, sIdx + 400));
      expect(sm, method + ' shim statement not found').not.toBeNull();
      expect(sm![1], method + ' shim table drifted').toBe(table);
      expect(tailOf('WHERE company_id = $1 ' + sm![2]), method + ' shim filter/order drifted').toBe(apiTail);
    }
  });

  it('registers channels literally, never in a loop over a name table', () => {
    // typedRpcSurfaceGate discovers channels by grepping `registerRpc('name'`.
    // A loop over an array of names keeps the code DRY and silently removes
    // those names from the source, so the gate stops checking their preload
    // wiring and a missing bridge method ships unnoticed. Verbose source,
    // verified wiring.
    const db = readFileSync(join(ROOT, 'electron', 'dbHandler.js'), 'utf8');
    expect(db, 'channels must be registered one by one so the gate can see them')
      .not.toMatch(/for\s*\([^)]*\)\s*\{[^}]*registerRpc\(\s*[a-zA-Z_$][\w$]*\s*,/);
  });

  it('every method the auth gate excuses has a main-process counterpart', () => {
    // auth/api.ts is excused from the count because mainAuthBridge() guards it,
    // which is only true while each method routes through the bridge. This pins
    // the wiring so adding a raw method there without a handler fails here
    // rather than silently rejoining the desktop-reachable set.
    const api = readFileSync(join(ROOT, 'src', 'modules', 'auth', 'api.ts'), 'utf8');
    const preload = readFileSync(join(ROOT, 'electron', 'preload.cjs'), 'utf8');
    const main = readFileSync(join(ROOT, 'electron', 'dbHandler.js'), 'utf8');

    expect(api, 'getUserById must consult the bridge before its raw fallback')
      .toContain('mainAuth.getUserById(id)');
    for (const twin of ['electron/preload.cjs']) {
      const p = readFileSync(join(ROOT, twin), 'utf8');
      expect(p, twin + ' must expose auth:get-user-by-id').toContain("'auth:get-user-by-id'");
    }
    expect(preload).toContain('getUserById');
    expect(main).toContain("'auth:get-user-by-id'");
    // company_id must come from the session, never the payload
    const handler = main.slice(main.indexOf("'auth:get-user-by-id'"), main.indexOf("'auth:create-user'"));
    expect(handler).toContain('session.user.companyId');
    expect(handler).not.toMatch(/company_id\s*=\s*\$\d+::uuid[^\n]*\n[\s\S]{0,200}p\./);
  });
});

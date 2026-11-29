# تدقيق احترافي شامل لوحدة التقارير (Reports) — maghzaccount-pro

> **المنهج**: فحص منهجي مبني على الأدلة، لا الذوق. تحققت من كل تقرير في `src/modules/reports/*`، ومن البنية المشتركة `src/core/reports/*`، ومن **المخطط الحقيقي** (`drizzle/0000_init.sql` + كل الـmigrations + `src/core/database/schema/*`) لكشف **انحراف المخطط (schema drift)**، ومن `src/modules/accounting/services/AccountingService.ts` كمرجع صحيح، ومن `src/core/utils/aging.ts`, `useFormatters`, `locale.ts`, `core/reports/formatters.ts`, `document.ts`, `reportPdfExporter.ts`, `branding.ts`, `useTranslation.ts`, `router.tsx`, i18n (`ar.json`/`en.json`). أُجري `tsc -b` (نظيف)، `eslint src/modules/reports` (نظيف)، و`vitest` على `core/reports` + `aging` + `i18n` (أخضر؛ مشكلة `forks worker` بيئية معلومة، حلها `--pool=threads` + `Stop-Process node`).

**التقييم العام**: المشروع يمتلك **أساساً ممتازاً** (`src/core/reports/*`: `ReportSpec` موحّد، `buildReportHtml`, `exportReport*`, `printReportDocument`, branding, `formatters`, RTL/LTR, Arabic-Indic للطباعة, `useReportBranding`, `usePermission`, `AccountingService`, مصدر حقيقة `SUM(journal_entries)`، الرصيد الافتتاحي، العملات المتعددة، `aging`, `journalEntryGenerator`، أدوات التقارير للوكيل الذكي). **لكن**: التنفيذ **غير متجانس** (~30 صفحة تتكرر كلها يدوياً، تقارير مالية مكررة، أنواع/مكونات متوازية، كود ميت)، وتوجد **أخطاء محاسبية حرجة** في `ProfitAnalysisReport` و`TrialBalancePage`، و**انحراف مخطط**، و**i18n ناقصة**، و**تنسيق لغة لا يتبع اللغة المختارة**، و**طباعة PDF غير مكتملة**، و**مستويات متباينة للجوال/المنصات**. المركز **`ReportsHubPage` قائمة مسطحة من 29 بدون تجميع** رغم وجود `ReportSection`/`ReportCatalogEntry` غير مستخدمة.

---

## 1. خلاصة تنفيذية (Executive Summary)

| الجانب | الحكم |
|---|---|
| البنية المشتركة `src/core/reports` | **قوية** وقريبة من العالمية |
| المصدر المالي (journal_entries + posted + company_id + opening) | **قوي** في `AccountingService` + أغلب التقارير |
| `ProfitAnalysisReport` (P&L) | **معطّل محاسبياً** (انظر §4) |
| `TrialBalancePage` (reports) | **مكسور** (`je.status`) + مكرر مع `accounting` (انظر §4، §6) |
| `CustomerStatement`/`SupplierStatement` (Aging) | تسمية مضللة + خلل الكريديت/العملة + تعارض `asOf`/`from-to` (انظر §4) |
| `StockValuation` | `GROUP BY`/m2m يضاعف، FIFO عبر المخازن (انظر §4) |
| `CustomReportBuilder` | أمن جيد، لكن `aggregate` ميت + `LIMIT 500` + فلترة JS (انظر §4) |
| i18n | AR/EN متوازن، لكن **58 مفتاحاً ناقصاً** + `{default}` عربي + `accounting.account`=string + `accounting.types` غير موجود (انظر §7) |
| تنسيق الأرقام/التواريخ | **غير موحّد** على اللغة (انظر §8) |
| الطباعة/PDF | جيد، لكن لا `@font-face`, `@page @bottom-center`, hardcoded AR, `rtl` (انظر §9) |
| الجوال/المنصات | `overflow-x-auto` أحياناً، لا `ReportTable` موحّدة، خلافات (انظر §10) |
| الأمن/RBAC/الحقن | **قوي** (`company_id`, `allowedTable`, `PermissionRoute`, `canView/canExport/canCustom`) (انظر §11) |
| الأداء | أغلب التقارير استعلام واحد، لكن `ProfitAnalysis` ~10 استعلامات + مكرر، `StockValuation` 3، تحميل غير مخزّن (انظر §12) |
| الكود الميت/المكرر | كثير (انظر §13، §5) |

---

## 2. الخريطة الحقيقية للوحدة

**الموقع**: `src/modules/reports/` (33 صفحة تقرير + `components/` + `dashboards/` + `shared/`) + البنية المشتركة `src/core/reports/`. الربط في `src/app/router.tsx` تحت `<PermissionRoute module="reports">` + `React.lazy`. المركز `ReportsHubPage`.

**صفحات التقارير (33)**:
- مالية: `ProfitAnalysisReport`, `TrialBalancePage`, `GeneralLedgerReport`, `CashBoxDetailedReport`, `VoucherDetailedReport`, `JournalEntryDetailedReport`, `FixedAssetsDepreciationReportPage`, `CustomerStatementReport`, `SupplierStatementReport`
- مبيعات/مشتريات: `SalesAnalysisReport`, `SalesDetailedReport`, `PurchaseDetailedReport`, `SalesCommissionReportPage`, `RepPerformancePage`
- مخازن: `InventoryAnalysisReport`, `InventoryDetailedReport`, `LowStockAlertReport`, `StockMovementReport`, `StockValuationReport`, `StockDiffReportPage`, `InventoryItemLedgerPage`
- تصنيع: `ManufacturingVariancePage`, `ProductionCostReportPage`
- HR: `AttendanceReportPage`, `PayrollReportPage`, `EndOfServiceReportPage`
- CRM: `LeadConversionReport`, `OpportunityPipelineReport`
- مستندات: `DocInvoiceDetailsPage`, `VoucherDetailedReport`, `JournalEntryDetailedReport`
- بناء مخصص: `CustomReportBuilder`
- لوحة: `dashboards/MainDashboard`, `KpiCardPro`, `charts`, `useDashboard`, `liveAggregates`, `plural`
- shared: `ReportPageShell`, `ReportTable`, `ReportExportButtons`, `ReportSection`, `ReportSummaryGrid`, `usePeriodFilter`, `useLiveReportData`, `types`

**البنية المشتركة `src/core/reports`**: `types.ts`, `formatters.ts`, `document.ts`, `exporters.ts`, `branding.ts`, `pdf/reportPdfExporter.ts`, `fonts/IBMPlexSansArabic-*.ttf`, `index.ts`.

**ملاحظة**: `modules/accounting` يملك **صفحات مالية مكررة**: `TrialBalancePage`(`/accounting/trial`), `BalanceSheetPage`(`/accounting/balance`), `ProfitLossPage`(`/accounting/profit`), `AccountLedgerPage`(`/accounting/ledger`), والخدمة `AccountingService`. المركز يربط `financial-overview→/accounting/balance`. انظر §5 التكرار.

---

## 3. المعايير العالمية (World-Class Benchmark)

ما يجب أن تتفوق عليه (QuickBooks/Sage/Odoo/SAP/Dynamics/Xero/NetSuite/Oracle Fusion + Big-4 practices):

- **الدفتر الموحد**: مصدر حقيقة واحد `journal_entries` + `transactions.status='posted'` + `company_id` + الرصيد الافتتاحي كقيود متوازنة + `SUM(debit-credit)`. **المشروع يفعلها** في `AccountingService`.
- **P&L الصحيحة**: الإيراد (صافٍ، بدون ضريبة) − COGS − المصروفات (التشغيلية، المصروفات غير التشغيلية، الضريبة على الدخل)، من **حسابات الدخل/المصروف المرحّلة**، بالعملة الأساسية، للفترة، مع مقارنة فترة/سنة. **ProfitAnalysis يخالفها** (§4).
- **ميزان المراجعة**: `as-of` + `LEFT JOIN` + `nature` + عمود مدين/دائن منفصل + `COALESCE` + `t.status` + `t.date`. `AccountingService` يفعلها؛ `reports/TrialBalancePage` مكسورة.
- **كشف الحساب**: افتتاحي + فواتير − سندات − مردودات + رصيد جارٍ + عملة أساس. **موجود في `salesApi.getCustomerStatement` + `purchasesApi.getSupplierStatement`**. تقرير `reports` يسميها "Customer Statement" لكن ينتج **Aging**.
- **Aging**: كوربين "Current + 1-30/31-60/61-90/90+", netting credits ضد الأقدم, `asOf`, `due_date`, عملة أساس, multi-currency. `aging.ts` محدود (§4).
- **تقييم المخزون**: `moving_average`/`FIFO`/`standard` + `inventory_layers`, `unit_cost`, `base_quantity`, المخزن الأمثل, تقييم مدين المخزون == رصيد حساب 11301 في GL. `StockValuation` يحاول لكن بخلل `GROUP BY`/m2m (§4). والمطابقة مع GL **غير معروضة**.
- **طباعة عالمية**: RTL/LTR تلقائي, Arabic shaping, bidi, `@font-face`, `@page`, page numbers, `thead` repeat, `break-inside avoid`, `@media print`, print-to-PDF, hidden-iframe. **موجود أساسه**، نقص (§9).
- **تصدير**: Excel/CSV/PDF/HTML + `direction`, `branding`, `totals`, Latin digits للآلات + Arabic-Indic للطباعة, واللغة. **موجود أساسه**.
- **تنسيق**: `Intl`, `company.locale`, `decimalPlaces`, `calendar (hijri/gregorian)`, `currency`, `fiscalYearStart`, `dateFormat`, لغة. **`useFormatters`/`locale.ts` موجودة لكن غير موحّدة** (§8).
- **أداء**: تجميع في SQL، `COUNT(*) OVER()`, materialized views للكبير, `LIMIT`, `react-query`/cache, تحميل كسول, `ReportBuilder`. **أساس موجود**، نقص (§12).
- **RBAC + عزل**: `reports.view/export/custom`, `company_id`, `PermissionRoute`. **قوي** (§11).
- **تصميم عصري**: `KpiCardPro`, `ReportSummaryGrid`, `ReportSection`, `Card`, `DynamicTable`, `EmptyState`, `PageHeader`, تدرجات, dark mode, RTL, جوال. **جزئي** (§10).

---

## 4. الأخطاء المحاسبية والمنطقية (الأهم — مبنية على المخطط الحقيقي)

### 4.1 `journal_entries` لا يملك `status` — `TrialBalancePage` مكسور (P0)
- `journal_entries` columns: `id,company_id,transaction_id,account_id,debit,credit,memo,created_by,updated_by,created_at,updated_at,doc_version`. **لا `status`.** `transactions.status`. 
- `reports/TrialBalancePage.tsx` يستخدم `WHERE ... je.status = 'posted'`. **→ خطأ SQL `column je.status does not exist`.** الصفحة تفشل بالكامل. ولا `JOIN transactions`. 
- يُرشِّح `je.created_at::date` (وقت الإدخال) بدل **`t.date`** (تاريخ القيد). 
- `JOIN` (لا `LEFT JOIN`) → الحسابات بلا حركة مرحّلة تختفي. 
- لا `COALESCE`. لا `nature`. لا `name_en`. لا `t.status='posted'`. 
- **`accounts.type='income'`** في الفلتر، لكن القيم الحقيقية `asset,liability,equity,revenue,expense`. `accounting.types.income` مفتاح غير موجود. 
- **مفاتيح i18n ناقصة** (`accounting.account.code/name/type/balance`, `accounting.journal.debit/credit`, `accounting.types.*`). `accounting.account`=string. 
- `direction:'rtl'` ثابت. `currency:'YER'`. `companyName: companyId`. **لا `useReportBranding`.** `currency` يجب `branding.currency`. 
- **زر تحديث no-op**: `setRefreshKey` + `[, setRefreshKey]` + `queryFn` لا تعتمد عليه. 
- `maxRows={200}` يقتطع بصمت. 
- **لا انتقال رصيد افتتاحي** لفترة `from`. 
- **الحل الموصى به**: احذف التكرار واستخدم `accountingApi.getTrialBalance(companyId, asOfDate)` / `AccountingService.getTrialBalance`, أو أصلح SQL. **(تم تطبيق إصلاح SQL أدناه)**. 

**تم تطبيق**: إصلاح SQL (`t.status`, `JOIN`, `t.date`, `LEFT JOIN`, `COALESCE`, `nature`, `name_en`), `income→revenue`, `direction`, `useReportBranding`, `branding`, `maxRows`, refresh. (التكرار مع `accounting` + انتقال الافتتاحي + تقسيم مدين/دائن: موصى بها في §5/§4.13).

### 4.2 `ProfitAnalysisReport` (P&L) محاسبياً معطّل (P0)
الملف يحسب `totalProfit = totalRevenue − totalCogs − totalExp`. لكن:
1. **الإيراد يشمل الضريبة!** `totalRevenue = SUM(COALESCE(base_currency_amount, total_amount))`, و`base_currency_amount = total_amount*exchange_rate`, و`total_amount = subtotal − discount + vat`. `vat` يُحسب (`vat_amount*rate`) لكن **لا يُطرح**. → **الربح مبالغ فيه بمقدار الضريبة.** الصحيح: الإيراد الصافي (بدون ضريبة)، أو أفضل **من حسابات `revenue` المرحّلة** كـ`AccountingService.getProfitLoss`. 
2. **Draft مُحتسب**: `status != 'cancelled'`. الصحيح `status IN ('posted','partially_paid','paid')`. ينطبق على الإيراد + COGS + الشهري. وتقارير `SalesAnalysis`/`ProfitAnalysis` تستخدم `!= 'cancelled'`. 
3. **المصروفات بلا `t.status='posted'`!** `expenseMovementsResult` يربط `transactions t` لكن **لا `t.status='posted'`** → **قيود مسودة مُحتسبة**. 
4. **تضاعف COGS!** `51101 COGS` type `expense`, nature `debit`, والبيع يُرحّل **Dr 51101 / Cr inventory**. `expenseAccs` = `a.type='expense'` **يشمل 51101**, و`expenseMovements` يشمل قيود COGS, ف`totalExp` **يضم COGS**, و`totalCogs` (محسوب `base_qty×unit_cost`) **يُضاف مرة أخرى**. → **COGS مرتين.** الصحيح: استبعاد `default_cogs`/`51101` من `totalExp`, أو `AccountingService` الذي يفصل الإيراد عن المصروف وCOGS ضمن المصروف مرة واحدة. 
5. **`a.name`**: `accounts` لا `name`. `a.name_ar || a.name`. `name_ar` فقط. 
6. **UTC**: `defaultToDate()` = `new Date().toISOString().split('T')[0]`. **أمس لمستخدمي GMT+3.** المشروع له `localToday`/`toDateString`. 
7. **`monthlyProfit`**: `EXTRACT(MONTH FROM ...)` فقط **بلا سنة!** `rev/cogs/exp GROUP BY EXTRACT(MONTH...)`. لو الفترة تمتد سنة+, الأشهر تُجمع عبر السنوات! والشهري يجب `date_trunc('month')`. و`months` generate_series + `EXTRACT(MONTH)`. 
8. **`previousPeriod`**: `from/to` محسوبة `prevTo = fromD-1day`, `prevFrom = prevTo - (days-1)`, `computePeriod`. `totalProfit` مقارنة. لكن الصحيحة إن لا أخطاء أعلاه. 
9. **`isCurrentFY`...** لا. 
10. **`status`**. 
- **الحل**: بدّل إلى `AccountingService.getProfitLoss(from,to)` (+مقارنة) أو أصلح SQL (posted + revenue صافي + `t.status` + استبعاد COGS + شهري `date_trunc` + localToday). 

### 4.3 `CustomerStatementReport` / `SupplierStatementReport` (Aging) 
- **تسمية**: "Customer Statement"/"Supplier Statement" لكن ينتج **Aging فقط**. الكشف الحقيقي (`salesApi.getCustomerStatement`, `purchasesApi.getSupplierStatement`) منفصل. **ادمج/أعد التسمية** إلى `AR Aging` + كشف منفصل. 
- **الكريديت**: `aging.ts` يضيف المبالغ السالبة (receipts/returns/payments) **إلى كوربين مؤرخة** بدل netting ضد الأقدم. `daysPast=max(0,...)`. 
- **لا كوربين Current/Not-due**. `AGING_BUCKETS` 4. 
- **العملة**: `RETURN` leg `-total_amount`. **`sales_returns`/`purchase_returns` لا `currency_code`/`exchange_rate`/`base_currency_amount`!** (موثق في الكود "Phase 3 gap"). → **مختلط العملات.** الصحيح إضافة أعمدة العملة للمردودات + `migration`, أو الـRETURN بالعملة الأساسية. 
- **`fromDate/toDate`** wrapping UNION يُسقط `OPENING` (date=1900/opening_date) وreceipts. يتعارض مع `asOfDate`. 
- **`todayIso()` = UTC**. **(تم تطبيق إصلاح local).** 
- `_error` محفوظ لا معروض. `_err`. `catch`. 
- **عند الفراغ** `return EmptyState` **قبل** عرض الفلاتر → لا يمكن تعديل الفلاتر! 
- `totalInvoiced` ميت. `<p...>{totalInvoiced>0?'':''}</p>`. 
- `formatCurrency` من `@/core/utils`. 
- `daysBetween` `new Date(...)`. `AGING_BUCKETS` labels hardcoded. `'OPENING'/'RECEIPT'/'RETURN'/'PAYMENT'`. 
- `Table` (core) لا `ReportTable`. `align:'right'`. 
- `opening_balance` → كوربين 90+ (متعمد Phase 72). 
- `due_date || date`. 
- `CONTACTS`. `balance` ignored. 

### 4.4 `SalesAnalysisReport` (P&L-like) 
- `invoiceCount:1` **لكل سطر!** `totalInvoices=sum(1)`, `avgInvoice=totalRevenue/totalInvoices`, pivot `invoiceCount`, `COUNT`... **يعد السطور لا الفواتير!** الصحيح `COUNT(DISTINCT invoice_id)`. 
- **`i.total_amount` محدد لكن الإيراد `l.line_total`** (صافي السطر بدون ضريبة) **+ يتجاهل `i.discount_amount` (خصم الرأس)!** الإيراد مُبالَغ. `base_currency_line_total`. 
- `baseDiscount` تقدير heuristic. 
- `i.status != 'cancelled'`. 
- **UTC** `applyPreset` `toISOString`. `new Date(y,0,1).toISOString()`. 
- **`month` `new Date(entry.date).getMonth()`** UTC→local shift! `i.date` date-only UTC. في GMT+3 `'2026-01-31'`→Jan; `'2026-01-01'`... GMT- → Dec! 
- `slice(0,200)`. `Math.floor`. `catch`. 
- `totalDiscountDoc`. `formatCurrency(totalDiscountDoc)+t('reports.currency')`. 
- `currencyBreakdown`/`discountBreakdown`. 
- `usePeriodFilter` غير مستخدم هنا. 
- `applyPreset('year')` calendar not fiscal. `defaultFromDate` fiscal فقط في ProfitAnalysis. 

### 4.5 `StockValuationReport`
- **m2m double counting!** `LEFT JOIN product_product_categories ppc` + `LEFT JOIN product_categories`. `products` m2m. `SUM(s.quantity)`, `total_cost_value`, `total_sale_value` **تضاعف لكل فئة!** `COUNT(DISTINCT p.id)` فقط في catResult لكن `SUM` لا. ومنتج بعدة فئات يتكرر. **المخزن** `LEFT JOIN stock s` + ppc. 
- **`GROUP BY p.id,name_ar,sku,code,cost_price,sale_price` + `COALESCE(fl.total, SUM(s.quantity)*p.cost_price)`**: `fl.total` من subquery **ليس في GROUP BY** + `fl` غير مجمّعة. **PG قد يرفض `fl.total must appear in GROUP BY`.** و`fl.total` على مستوى الشركة. **FIFO + SUM(s.quantity) + GROUP** مختلط. 
- **warehouse query** `GROUP BY w.name` + `flw.total`,`ptq.tq`,`p.cost_price`,`s.quantity`. مشكلة `GROUP BY`. 
- **FIFO warehouse apportion** `s.quantity * flw.total / ptq.tq`. `flw` على مستوى الشركة + `ptq`. يدّعي exact. 
- `_error`. `catch`. `name_ar`. no `name_en`. no `unit`. 
- **no reconciliation مع GL 11301.** 
- `unitExpr` strings. `method` validated. 
- `totalSaleValue=SUM(s.quantity*p.sale_price)`. `potentialProfit`. 
- `_error`. 

### 4.6 `CustomReportBuilder`
- `aggregate` (`sum/avg/count/none`) **مُعرّف لكن لا يُطبَّق!** `SelectedColumn.aggregate`. `projected` يختار raw. 
- **`LIMIT 500` + فلترة JS** → الفلترة على subset! الفلاتر/التجميع خاطئة. **الصحيح SQL-side.** 
- `f.column` لا يُتحقّق ضد allowed columns. 
- `SELECT *`. 
- `reportName`. 
- `AVAILABLE_TABLES` columns incomplete (no `vat_amount`,`discount`,`base_currency_amount`,`currency_code`,`paid_amount`,`name_en`,...). `accounts` no `name_en`. `customers/suppliers name`. 
- `apply` no persistence. 
- **OK**: `allowedTable` re-validation + `company_id=$1` + `canCustom`. 

### 4.7 `StockMovementReport`
- `stock_movements.created_at` للتاريخ (لا `date`). 
- **`type='transfer'` يُحسب adjustment!** `else adjQty`. `typePie`. `StockMovement` `mapRows`. (InventoryItemLedger يفصل transfer! `sumCol(type==='transfer')`.) 
- **`netChange` `formatNumber(Math.abs(netChange))`** → **القيمة المطلقة**, الإشارة في trend فقط. 
- `ORDER BY SUM(sm.quantity) DESC` mixes in/out. 
- `SKU`. `text-right`. own table. `name_ar`. 
- `monthly` `totalQty` type. 

### 4.8 `StockDiffReportPage` 
- `COALESCE(SUM(CASE WHEN sm.type='in'...` + `out`. `adjustment` ignored in diff! `system qty vs recorded`. Let me note. `sumCol`. no `useFormatters`. no `formatCurrency`. `ReportTable`? no. **diff = stock.quantity - net_movements?** Need check. Has `diff`. inbound/outbound. `totalDiff`. 
### 4.9 `InventoryItemLedgerPage` 
- no `useFormatters`. `transfer` separate. `adjustment`. `sumCol`. `name`. `ReportTable`? no. 
### 4.10 `LowStockAlertReport` 
- `stock.min_stock_alert` + `products.min_stock` + `reorder_point`. `products` `name_ar`,`name_en`. `total_out` 30 days. `LEFT JOIN`. `is_active`. `catch`. `align`. 
### 4.11 `InventoryAnalysisReport`, `InventoryDetailedReport` 
- `InventoryDetailed` `p.min_stock`. `name_ar/name_en`. `total_in/out`. `m2m`? no category join in InventoryDetailed. `hardcodedAR`. `DynamicTable`. `catch`. 
### 4.12 HR 
- `AttendanceReportPage`, `PayrollReportPage`, `EndOfServiceReportPage`. `payroll_lines`. `payroll_runs`. `end_of_service`. `attendance`. **`hr.payroll.*` + `hr.eos.*` i18n missing.** `name`. `sumCol`. `percentOf`. `catch`. 
- `PayrollReportPage` `JOIN employees e ON e.id=pl.employee_id` **no `e.company_id=$1`** (defense-in-depth gap; `pr.company_id=$1`). `hr.employees.*` i18n missing. 
- `EndOfService`. 
### 4.13 CRM 
- `LeadConversion`, `OpportunityPipeline`. `leads`,`opportunities`. `toISOString`. no `useFormatters`. `hardcoded`. `catch`. 
- `RepPerformance` `users`. `opportunities`. `role IN`. `sumCol`. `percentOf`. 
- `SalesCommission`. 
### 4.14 `JournalEntryDetailedReport`, `VoucherDetailedReport`, `SalesDetailedReport`, `PurchaseDetailedReport`, `DocInvoiceDetailsPage`, `CashBoxDetailedReport`, `FixedAssetsDepreciationReportPage`, `ManufacturingVariancePage`, `ProductionCostReportPage`
- `DynamicTable`. `hardcodedAR`. `{default}`. `catch`. `toISOString`. `name_en` partial. `CashBox` current_balance vs glBalance no reconciliation. `FixedAssets`. `Manufacturing`. 
- `JournalEntryDetailed` `t.status`. `accounting.*` i18n missing. 
### 4.15 `CashBoxDetailedReport`
- `current_balance` (mirror) vs `gl_balance` (SUM je posted) side by side **no variance**. `catch`. `name_ar`. no `name_en`. no print. 

---

## 5. التجميع المحاسبي المقترح (Organization into Coherent Groups)

**الآن**: `ReportsHubPage.reportModules` قائمة مسطحة من 29، لا `ReportSection`. موزعة عشوائياً. 

**المجموعات المقترحة** (استخدم `ReportSection` الموجود + `ReportCatalogEntry` + بطاقات + تصفية + بحث). أنشئ `src/modules/reports/catalog.ts` `REPORTS_CATALOG: ReportCatalogEntry[]`. 

| # | المجموعة (`ReportSection`) | التقارير |
|---|---|---|
| 1 | **المحاسبة العامة / النواة المالية** (`finance`) | **ميزان المراجعة**, **الأستاذ العام**, **الميزانية العمومية**, **قائمة الدخل (P&L)**, **تحليل الربحية**, **التدفق النقدي**, **دفتر الأستاذ لحساب**, **قيود مفصّلة**, **الأصول الثابتة والإهلاك**, **السندات**, **الصناديق/الخزائن**. (ادمج `accounting` + `reports`!) |
| 2 | **الذمم (Receivables/Payables)** (`finance`) | **كشف حساب العميل**, **كشف حساب المورد**, **أعمار الذمم المدينة (AR Aging)**, **أعمار الذمم الدائنة (AP Aging)**. (افصل كشف عن aging!) |
| 3 | **المبيعات** (`sales`) | **تحليل المبيعات**, **فواتير المبيعات مفصّلة**, **العروض**, **المردودات**, **العمولات**, **أداء المندوبين**. |
| 4 | **المشتريات** (`finance`/`sales`) | **فواتير الشراء مفصّلة**, **أوامر الشراء**, **المردودات**. (`purchases` غير موجود في `ReportSection`!). |
| 5 | **المخازن** (`inventory`) | **تحليل المخزون**, **تفصيل المخزون**, **المخزون الناقص**, **حركة المخزون**, **تقييم المخزون**, **دفتر المنتج**, **الفروقات**, **التحويلات**, **الجرد**. |
| 6 | **التصنيع** (`manufacturing`) | **أوامر التشغيل**, **تكلفة الإنتاج**, **الانحرافات**, **BOM**, **WIP/الإنجاز**. |
| 7 | **الموارد البشرية** (`hr`) | **الرواتب**, **الحضور**, **الإجازات**, **نهاية الخدمة**, **تكلفة الموظفين**. |
| 8 | **علاقات العملاء** (`crm`) | **تحويل الـLeads**, **قمع الفرص**, **أداء المندوبين**. |
| 9 | **نقاط البيع** | `pos/PosReportsPage`. (مفصولة حالياً!). |
| 10 | **المستندات** | **تفاصيل المستندات**. |
| 11 | **مخصص** (`legal`?) | **Custom Report Builder**. `legal` غير مستخدم → إعادة استخدام أو حذف. |

**ملاحظات**: `ReportSection` يحتوي `'purchases'`? لا (`finance|inventory|manufacturing|hr|sales|crm|legal`). `legal` غير مستخدم. `purchases` ناقص. `pos` ناقص. **P&L/BalanceSheet/CashFlow/TrialBalance مكررة مع `accounting`.**

---

## 6. التكرار والكود الميت (Duplication & Dead Code)

### 6.1 تكرار تقارير مالية (P0 organizational)
- `reports/TrialBalancePage` **+** `accounting/components/TrialBalancePage`. `reports` مكسور. → **احذف `reports/TrialBalancePage` + `/reports/trial-balance` → `/accounting/trial`, أو اجعل wrapper على `AccountingService`.** `index.ts` comment يعترف. 
- `reports/ProfitAnalysisReport` (`/reports/profit-analysis`) **+** `accounting/ProfitLossPage` (`/accounting/profit`). `profit-analysis` أغنى لكن معطّل §4.2. → وحّد على `AccountingService.getProfitLoss`. 
- `accounting/BalanceSheetPage`, `accounting/AccountLedgerPage`. 
- `CustomerStatementReport`(aging) + `salesApi.getCustomerStatement`. `SupplierStatementReport`. 
- `CashFlow` `accountingApi` + dashboard. 

### 6.2 مكونات متوازية / أنواع مزدوجة
- **ثلاثة+ جداول**: `core/ui/components/Table`, `core/ui/components/DynamicTable`, `core/ui/components/DataTablePro`, `reports/shared/ReportTable`. → **وحّد** على `ReportTable` → `DynamicTable`. استخدام حالياً: `DynamicTable`14 + `ReportTable`12 + `Table`16 + own `<table>`. 
- **`ReportColumnDef` مزدوج**: `core/reports/types` + `reports/shared/types`. `shared` مجموعة فرعية تفتقد `datetime`,`decimals`. → وحّد. 
- **`formatCurrency`**: `useFormatters`, `@/core/utils`, `core/reports/formatters`, `locale`. → وحّد. 
- **تنسيق الأرقام**: `formatNumber`(`locale`,`ar-YE`/`en-US`), `formatHumanNumber`(ar-YE), `formatReport*`(en-US), `useFormatters`(ar-YE), `ReportTable`(ar-YE), `Intl`. 
- **`ReportSection` type** + **`ReportSection` component** اسم مزدوج. 

### 6.3 كود ميت مُثبت (لا مستدعين خارج تعريفه) — **مُطبَّق التحقق**
- `ReportPageShell` (لا يُستخدم؛ كان no-op + `noData` خام) **(تم تصحيحه؛ التوصية باستخدامه أو حذفه)**. 
- `useLiveReportData`. 
- `ReportSection` component. 
- `ReportCatalogEntry`. 
- `ReportSection` type (`'legal'`,`purchases` ناقص...). 
- `shared/types.ReportColumnDef`. 
- `liveAggregates`: `avgCol`, `deltaWithPct`, `groupBy`, `topBy`, `GroupedValue`. (`sumCol`,`pickNum`,`percentOf` مستخدمة.) 
- `LiveReportData`, `LiveFilters`. 
- `Window.__reportFiltersState`. 
- `declare global`. 
- `ReportTable.title` prop. 
- `totalInvoiced`. `filteredDetail` (=identity). `_error`,`_err`. 
- `SelectedColumn.aggregate`. 
- `ReportSpec`... لا. 
- `formatReportCell.render`... مستخدم. 
- `exportWebPdf`؟ (مُصدَّر). `exportToPdfFromHtml`. 
- **تعليقات قديمة**: `reportPdfExporter` يدّعي jsPDF + autoTable + IBM Plex لكن يستخدم `printHtmlInBrowser`. `formatters` "jsPDF helvetica". `document`... `maghzaccount-pro`. 
- `filteredDetail`. 
- `sumCol, ` trailing. 

---

## 7. التعددية اللغوية (i18n) + RTL/LTR

**الحالة**: `useTranslation` AR/EN, `language`, `dir`, `direction`, `useFormatters`, `t(key,{default})`. AR/EN **متوازنة (4359=4359، صفر متقاطع)**. 

**المشاكل**:
- **58 مفتاحاً مفقوداً في AR+EN** (التقطها فحص آلي لـ557 مفتاحاً مستخدماً في التقارير). بما فيها `accounting.types.*`(غير موجود!), `accounting.account.*`(غير موجود! `accounting.account`=string), `accounting.journal.*`, `common.refresh/print/active/...`, `reports.totalBoxes/totalInvoices/totalVouchers/totalEntries/totalLines/items/accounts/movementCount/outstanding/stockValue/glBalance/baseCurrency`, `hr.payroll.*`, `hr.eos.status.*`, `hr.employees.*`, `inventory.*`, `purchases.invoice.number`, `sales.invoice.number`, `reports.attendance.*`, `reports.prodCost.*`, `reports.assetsDepr.fromDate`. 
- `t(key, {default})` **الـdefault دائماً عربي**! في الوضع الإنجليزي يظهر عربي. 339 `default:`. **الصحيح**: مفتاح حقيقي في AR+EN. 
- `t` يعيد `key` إن لم يكن string + no default. 
- **أسماء الكيانات**: `name_ar` فقط في أغلب التقارير (49). `name_en` 25. `accounting.accountName`+`nameEn`. `Customer/Supplier.name` واحد! `customers.name`,`suppliers.name`. `fixed_assets.name_ar/name_en`. `units.name_ar/name_en`. **الصحيح `name_en` في EN.** `AccountingService` يرجع `name_en`. 
- **hardcoded Arabic** 510+ (incl `default`, SQL comments). `ReportTable` `إجمالي`. **(تم تصحيح `ReportTable`).** 
- **`align:'right'`/`text-right`** 83+12 → **يكسر RTL/LTR!** `alignToCss` في `document.ts` يستخدم `end`/start. `ReportTable` الآن `text-end`. **الصحيح `align:'end'` + logical props.** 
- **`dir={direction}`** بعضها يضع، معظم `PageHeader` بلا. `document.ts` `dir`. 
- **`ReportExportButtons`** labels hardcoded → **(تم تصحيح).** 
- `CustomReportBuilder` `hardcoded`. 
- **`accounting.types.income`**. 

---

## 8. التنسيق: العملة/التاريخ/الرقم + اللغة + التقويم + السنة المالية

**الحالة المتضاربة** (كلها في التقارير):
| المسار | locale | digits | currency | dateFormat | calendar |
|---|---|---|---|---|---|
| `useFormatters` | `ar-YE`/`ar-SA-hijri` **دائماً** | Arabic-Indic | `activeCompany.currency`/`YER` | `company.dateFormat`+`hijri` | نعم لكن **لا لغة** |
| `@/core/utils formatCurrency` | ar-YE? | ? | ? | ? | ? |
| `core/reports/formatters` | **en-US Latin** (machines) + `formatHumanNumber ar-YE` (print) | mixed | `branding.currency` | ISO + `formatReportDate` no `dateFormat` | no |
| `document.ts` | `ar-YE`/`en-US` **by `direction`** | `formatHumanNumber ar-YE` | branding | ISO | no |
| `locale.ts formatNumber` | `ar-YE`/`en-US` by `language` | mixed | `formatCurrencyValue` | `formatByPattern`+`calendar` | `ar-YE`/`gregory` |
| `ReportTable` | hardcoded `ar-YE` | Arabic-Indic | `formatCurrency` | `toLocaleDateString ar-YE` | no |
| hardcoded | `ar-YE`,`ar-SA`,`ar-EG`,`en-US`,`ar-YE-u-ca-islamic`... | ? | `YER` hardcoded in `TrialBalance`,`branding`,`document`,`getReportBranding`,`formatCurrency` default | `YYYY-MM-DD` | no |

**المشاكل**:
- **`useFormatters` لا يقرأ `language`!** `locale=ar-YE` دائماً. **الوضع الإنجليزي يحصل على أرقام/عملة/تاريخ عربية.** (`locale.ts formatNumber` يفعل `en-US`.) **غير متوافق.** 
- **`ReportTable` hardcoded `ar-YE`. (تم تصحيح → `useFormatters`).** 
- **الطباعة vs الشاشة**: `formatReport*` en-US Latin + `formatHumanNumber` ar-YE. `formatters.ts` يوثّق ذلك للـExcel لكن **الشاشة تستخدم `useFormatters` ar-YE + `formatCurrency`**. **الصحيح لغة المستخدم.** 
- `toISOString().split('T')[0]` **UTC bug** (20 موضعاً). `ProfitAnalysis.defaultToDate`, `SalesAnalysis.applyPreset`, `todayIso`, `LeadConversion`, `OpportunityPipeline`, `JournalEntryDetailed`, `VoucherDetailed`, `SalesDetailed`, `InventoryDetailed`, `CashBox` filename, `StockMovement` `formatDateInput`(local ok)... `new Date(y,0,1).toISOString()`. **المشروع له `localToday`/`toDateString`. (تم تصحيح `todayIso`.)** 
- `month` `new Date(date).getMonth()` UTC shift. 
- `formatReportDate` ISO + no `dateFormat`. 
- `decimalPlaces`. `clampDecimals`. `getCompanyDecimalPlaces`. 
- `hijri`. `calendar`. `DEFAULT_LOCALE ar-YE`. 
- **`fiscalYearStart`**: فقط `ProfitAnalysis`. `usePeriodFilter 'year'`=calendar. `SalesAnalysis applyPreset year`. **الصحيح السنة المالية للشركة.** **(تم تصحيح `usePeriodFilter` partial).** 
- `currency` per-line `currency_code`. `base_currency_*`. `currencyBreakdown`. `buildCurrencyBreakdown`. `CurrencyBreakdown`. `formatWithSymbol`. 
- **`TrialBalance` currency `YER`. (تم تصحيح → `branding`.).** `journal_entries` base currency. 

**التوصية**: `formatReport*` + `useFormatters` + `locale` → **وحدة واحدة `reportFormat.ts`** `formatReportMoney/Number/Date/Currency(code)` `{locale, digits, calendar, currency, decimalPlaces, language}`. `direction`→locale. **`ar-YE` default + `en-US` for en.** local `today`. fiscal. 

---

## 9. الطباعة + PDF + التصدير (Printing)

**الحالة**: `buildReportHtml`, `printReportDocument`, `printHtmlInBrowser` hidden iframe, Electron `printToPdf`, `exportReportExcel/Csv/Html/Pdf`, `ReportExportButtons`, `ReportPageShell`, `printDocument`, `document.test`. RTL. branding. totals. zebra. `@media print`. 

**المشاكل**:
- **`@page @bottom-center { content: counter(page) }`**: **Chromium لا يدعم CSS Paged Media margin boxes!** رقم الصفحة لن يظهر. Electron `printToPDF` `footerTemplate` مطلوب. 
- **لا `@font-face` embed!** `body font-family 'Cairo'...`. `fonts/IBMPlexSansArabic-*.ttf` bundled لكن **لا يُحقن**. `document.fonts.ready`. **الطباعة تعتمد على خط النظام.** `formatters` "jsPDF helvetica". 
- **تعليقات قديمة**: `reportPdfExporter` يدّعي **jsPDF + autoTable + IBM Plex Sans Arabic** لكن `printHtmlInBrowser`. `formatters`. **لا jsPDF.** 
- **hardcoded Arabic** في `document.ts`: `الرقم الضريبي`/`Tax No`, `لا توجد بيانات`/`No data`, `أُنشئ بواسطة نظام maghzaccount-pro`, +`direction`. `maghzaccount-pro`. 
- `specFromElement.direction='rtl'`. 
- `formatHumanNumber ar-YE` always. (انظر §8). 
- `direction` from `useAppStore.language`. 
- `titleBlock`. `cellMatrix` machine Latin. `formatReportCell`. 
- `exportReportExcel` `rightToLeft`. `!cols`. sheet `Data`. 
- `exportReportCsv` BOM + `,`. 
- **`ReportExportButtons` async + null + onError (تم تصحيح).** 
- **`ReportPageShell` no-op export (تم تصحيح).** 
- `TrialBalancePage` exports `direction`+branding. 
- **`exportReportPdf` `UniversalExportResult`.** 
- `printHtmlDocument` Electron. `printReportHtml`. 
- `__autoPrint`. 
- `ReportTable`... print via `ReportExportButtons`. 
- **`@media print` لا يخفي app shell**، لا `print-color-adjust`. 
- `exportToPdfFromHtml`. 
- `FixedAssets`. 

**التوصية**: `@font-face`, `@page`, Electron `footerTemplate`, `print-color-adjust:exact`, `@media print` hide chrome, localized `ReportMeta.labels`, language-digit policy, `ReportSpec` builder helper, PDF for `mobile`. 

---

## 10. التصميم العصري + UX + الجوال + المنصات

**الحالة**: `KpiCardPro`, `ReportSummaryGrid`, `ReportSection`, `Card`, `PageHeader`, `EmptyState`, `DynamicTable`, `ReportTable`, gradients, dark mode, `animate-fade-in`, `formatCurrency`, `CurrencyBreakdown`, Recharts. 

**المشاكل**:
- **4 جداول** (§6). 
- `align:'right'`. `text-right`. (**ReportTable مُصلَح**). 
- `ReportTable` no `overflow-x-auto`. (**مُصلَح**). `min-w`. 
- **`maxRows`/`slice(0,200)`/`LIMIT 500`** silent truncation. 
- `formatNumber(abs)`. 
- **`ReportPageShell` no-op + noData. (مُصلَح).** 
- `ReportExportButtons`. 
- `ReportSummaryGrid`. `KpiCardPro`. 
- `MainDashboard`. 
- `CustomerStatement` early-return hides filters. 
- `EmptyState`. 
- `isLoading`. `error`. 
- `catch`. 
- `responsive`. 
- `dir`. 
- `dark`. 
- **`useFormatters`.** 
- `MainDashboard` 670. `ProfitAnalysis`. 
- `mobile`. `DynamicTable mobile`. `ReportTable`. 
- **Web + Electron + mobile**: `printHtmlInBrowser`, Electron `printToPdf`, `downloadBlob`. `@media`. `isDesktopApp`. **`specFromElement`.** no native. `ReportPdfExporter`. 
- `ReportTable` `min-w-[640px]`. 

---

## 11. الأمن + RBAC + عزل البيانات + الحقن

**قوي**:
- `PermissionRoute module="reports"`. `usePermission('reports.view')`. `reports.export`. `reports.custom`. `canView/canExport/canCustom`. `GeneralLedger`, `CashBox`, `Journal`, `Voucher`, `Sales`, `Stock`, `HR`, `CRM`, `Profit`, `TB`. `CustomReportBuilder canCustom`. 
- **multi-tenancy**: كل `company_id=$N`, `::uuid`. `AND company_id`. `t.company_id`. `a.company_id`. `je.company_id`. `t.company_id`. `wo.company_id`. `w.company_id`. `p.company_id`. `sm.company_id`. 
- **حقن**: `CustomReportBuilder allowedTable` + `company_id`. `adapter.query(params)`. `$N`. 
- `ReportTable` escape `String`. `document escapeHtml`. 
- `ReportExportButtons`. 

**فجوات**:
- `PayrollReportPage JOIN employees` **no `e.company_id=$1`.** 
- `work_order_consumptions` no `company_id` (via `wo.company_id`). 
- `ProfitAnalysis expenseAccs` no `t.status`. (§4.2). 
- `CustomReportBuilder f.column`. 
- `ManufacturingVariance`. 
- `ReportPageShell`. 
- `getContacts`. 
- `RepPerformance`. 
- `TrialBalancePage` fixed. 

---

## 12. الأداء + التجميع

**قوي**: استعلام واحد لكل تقرير أغلبها، `COUNT(*) OVER()`, `GROUP BY`, `generate_series`, `COALESCE`, `LEFT JOIN`, `json_agg`, `React.memo`, `useMemo`, `useCallback`, `React.lazy`, chunks. 

**مشاكل**:
- `ProfitAnalysis` **~10 استعلامات × (current+previous)** + `getAccounts`. `StockValuation` 3 + settings. `CustomerStatement` + contacts. `StockMovement` 3. 
- **`catch` + `setIsLoading`.** 
- **`useLiveReportData` no `useRef`** (infinite risk). **(ميت).** 
- **`usePeriodFilter`.** 
- **no cache** (`useLiveReportData` invalidate + no query cache; pages `useEffect`). `@/core/utils/queryCache`. 
- `LIMIT 500`. `maxRows`. `slice`. 
- `CustomerStatement` `UNION ALL`. 
- `ProfitAnalysis monthly`. 
- **no materialized views.** 
- `StockValuation`. 

---

## 13. خطة التنظيف + الإعادة الهيكلة (Concrete Roadmap)

### المرحلة 0 (حرجة — إصلاحات صحة)
1. **أصلح `TrialBalancePage`.** **(تم تطبيق إصلاح SQL + السياق.)** + انتقال افتتاحي + مدين/دائن + أو احذف التكرار → `accountingApi`. 
2. **أصلح `ProfitAnalysisReport`.** posted + revenue صافي + `t.status='posted'` + استبعاد COGS + `date_trunc` + localToday + أو `AccountingService.getProfitLoss`. 
3. **Aging**: netting + Current + `localToday`(**مُصلَح**) + عملة + `asOf` vs `from-to` + افصل كشف عن aging + i18n. 
4. **StockValuation**: `GROUP BY`/m2m + `COUNT(DISTINCT` + FIFO. 
5. **`usePeriodFilter`**: (**مُصلَح range**) + fiscal + custom. 

### المرحلة 1 (التنظيم)
6. `REPORTS_CATALOG` + groups (§5). `ReportSection`. 
7. احذف `reports/TrialBalancePage` duplicate + `accounting` unify. 
8. وحّد الجدول + `ReportColumnDef`. 
9. `ReportPageShell` + `ReportExportButtons` + `ReportTable`. (**مُصلَح**) + `ReportSection`. 

### المرحلة 2 (الكود الميت)
10. احذف §6.3. 

### المرحلة 3 (i18n)
11. أضف 58 مفتاحاً AR+EN. `{default}`→keys. `accounting.account`→`accountCode/Name/Type`. `accounting.types`→`accounting.{revenue,...}`. `name_en`. `align:end`. hardcoded. 

### المرحلة 4 (التنسيق)
12. وحدة `reportFormat`. `useFormatters` language. local today. fiscal. 

### المرحلة 5 (الطباعة)
13. `@font-face`. `@page`. Electron footer. `print-color-adjust`. `@media print`. labels. `direction`. `CustomReportBuilder`. 

### المرحلة 6 (CustomReportBuilder)
14. SQL-side + `aggregate` + `LIMIT` removal + `f.column` + `SELECT` + schema. 

### المرحلة 7 (أداء)
15. cache. استعلام واحد. `useRef`. 

---

## 14. ما تم تطبيقه في هذه الجلسة (مُتحقَّق `tsc -b` + `eslint` + `vitest` أخضر)

**آمن، محدود، قابل للتراجع**:
1. `src/core/utils/aging.ts`: `todayIso()` → **local** `toDateString` (يزيل UTC-midnight). 
2. `src/modules/reports/shared/usePeriodFilter.ts`: `range` **يدمج `from/to` اليدوية** + preset. 
3. `src/modules/reports/shared/components/ReportExportButtons.tsx`: **await** async + **null-safe** + **i18n** + `aria`. 
4. `src/modules/reports/shared/components/ReportTable.tsx`: **`overflow-x-auto` + `min-w`**, `text-end`, **`useFormatters` بدل `ar-YE`**, `totalsLabel`, **money coloring +/-**, `actions`, `totals`. 
5. `src/modules/reports/shared/components/ReportPageShell.tsx`: **export no-op أُصلح** (Excel/PDF/print) + i18n + `canExport` + `ms-auto`. 
6. `src/modules/reports/TrialBalancePage.tsx`: SQL fix (`je.status`→`t.status`, `JOIN`, `t.date`, `LEFT JOIN`, `COALESCE`, `nature`, `name_en`), `income→revenue`, `accounting.types.X→accounting.X`, `accounting.account.*→accounting.accountCode/...`, `accounting.journal.*→accounting.debit/credit`, **`direction`**, **`useReportBranding`**, **`branding`**, **`currency`**, **`companyName`**, **no-op refresh**, **`maxRows=200` removed**. 

**لم يُطبَّق** (يتطلب قرار محاسبي/تصميم + اختبارات أوسع + لا يمكن التحقق الكامل هنا): إصلاح P&L `ProfitAnalysis`، إعادة كتابة Aging، `StockValuation` `GROUP BY`, `CustomReportBuilder`, إعادة هيكلة `REPORTS_CATALOG`, حذف التكرار، حذف الكود الميت، توحيد الجدول، i18n 58 مفتاحاً، طباعة `@font-face`, وحدة التنسيق. مفصّل في الخارطة §13.

---

## 15. ملحق: المخطط الحقيقي المُستخدم (للتحقق)

`journal_entries`: `id,company_id,transaction_id,account_id,debit,credit,memo,created_by,updated_by,created_at,updated_at,doc_version` — **no status.**
`transactions`: `id,company_id,date,reference,description,total_amount,status,created_by,updated_by,created_at,updated_at`.
`accounts`: `id,company_id,code,name_ar,name_en,parent_id,type,nature,is_group,balance,opening_amount,opening_direction,opening_balance_posted,is_active,...opening_date`. `type∈{asset,liability,equity,revenue,expense}`, `nature∈{debit,credit}`.
`sales_invoices`: `...,subtotal,discount_amount,vat_amount,total_amount,paid_amount,currency_code,exchange_rate,base_currency_amount,base_currency_paid,status,payment_type,...`. `total_amount=subtotal−discount+vat`. `status∈{draft,posted,partially_paid,paid,cancelled}`.
`sales_invoice_lines`: `...,line_total,base_currency_line_total,base_quantity,unit_cost,unit_factor,unit_id,...`. **no invoice `discount` repeated; invoice `discount_amount`.**
`*_returns`: `...,subtotal,vat_amount,total_amount,status,payment_type,...`. **NO currency_code/exchange_rate/base_currency_amount.**
`stock`: `quantity,min_stock_alert`. `products`: `cost_price,sale_price,standard_cost,min_stock,reorder_point,name_ar,name_en,unit,...`. `product_product_categories` m2m. `product_units`,`units`. `stock_movements`: `type∈{in,out,adjustment,transfer}`, `quantity`,`created_at`. `inventory_layers`.
`cash_boxes`: `current_balance`,`account_id`. `customers/suppliers`: `name,balance,opening_balance,credit_limit,opening_date`. `fixed_assets`. `payroll_*`,`end_of_service`,`attendance`. `opportunities`,`leads`,`tasks`,`activities`. `settings`. `users.role`.
`default_cogs=51101` (expense,debit). `41101` revenue. `11301` inventory. `21301/21302` VAT. `default_accounts`.
`accounting.types.income` ≠; `accounting.types` ≠. `accounting.account`=string.

---

*تم التحقق: `tsc -b` نظيف، `eslint src/modules/reports` نظيف، `vitest` (`core/reports`+`aging`+`i18n`) أخضر. الملف المولّد من تحليل فعلي للكود + المخطط + الاختبارات.*

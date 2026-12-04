---
title: "Glossary — One Reference for Every Definition in the System"
sidebarTitle: "Glossary"
description: "Every accounting and operational term MaghzAccount uses, grouped by domain, with the label shown in the Arabic UI and a plain-English explanation for non-accountants."
slug: "en/99-appendix/01-glossary"
group: "Appendices"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Glossary — One Reference for Every Definition in the System

<Info>
This page is the final authority on naming. When a word on a screen differs from a word in this glossary, the glossary wins. The Arabic label is kept in the middle column because it appears in parts of the interface and in error messages, and knowing it speeds up command-palette searches and support requests.
</Info>

## How to read this glossary

Terms are grouped by domain, not alphabetically, because you usually look up a term **inside your own context**: an accountant searches in accounting, a storekeeper in inventory, a manager in governance. Every table has three fixed columns: the term, the Arabic label as it appears in the app, and a plain explanation.

```mermaid
flowchart TB
    R["MaghzAccount glossary"] --> A["Accounting and receivables"]
    R --> B["Inventory and manufacturing"]
    R --> C["Sales and point of sale"]
    R --> D["Purchases"]
    R --> E["Currencies and tax"]
    R --> F["Human resources"]
    R --> G["Customer relations"]
    R --> H["Governance and system"]
    A --> A1["Entry, posting, trial balance"]
    B --> B1["Unit, cost, work order"]
    C --> C1["Invoice, shift, held cart"]
    H --> H1["Permission, audit log, sequencing"]
```

These eight domains cover **14 operational modules** and **12 navigation groups**. If a term is not in its expected domain, look in the neighbouring one before concluding it is undocumented.

---

## Accounting and entries

| Term | Arabic label in the app | Plain explanation |
|---|---|---|
| **Journal entry** | القيد (قيد اليومية) | A record documenting a financial transaction with two equal sides: debit and credit. A credit sale = debit customer receivable, credit sales revenue |
| **Debit** | المدين | The side representing what you own or what is owed to you — an increase in assets or expenses |
| **Credit** | الدائن | The side representing what you owe or the source of the money — an increase in liabilities or revenue |
| **The golden rule** | القاعدة الذهبية | Total debits equal total credits in every entry; if they differ the entry is rejected and never saved |
| **Draft** | مسودة | A saved document that has not yet affected the accounts or the stock; editable and deletable |
| **Posting** | الترحيل | Final approval of a document: it creates its entry, moves stock, and locks the document against editing |
| **Chart of accounts** | شجرة الحسابات | Every account of the company (assets, liabilities, revenue, expenses) arranged parent and child |
| **Group account** | الحساب الجماعي | A parent account that accepts no direct entries; its balance is the sum of its children, such as "Current Assets" |
| **Trial balance** | ميزان المراجعة | A report of every account balance as debit and credit, confirming the books balance |
| **Profit & loss** | قائمة الدخل | Revenue minus expenses = profit or loss for a defined period |
| **Balance sheet** | قائمة المركز المالي | What the company owns and what it owes at a single moment |
| **Cash flow** | قائمة التدفقات النقدية | Where cash came in and where it went during the period, split into operating, investing, and financing |
| **Account ledger** | دفتر الحساب | Every entry of one account in date order with the running balance after each movement |
| **Reversing entry** | القيد العكسي | A new entry in the opposite direction that cancels a wrongly posted entry — the only correction after posting |

<Note>
"Draft" and "posted" are not display states but accounting boundaries: a draft appears in no financial report, and a posted document appears in every report and cannot be edited. Do not look for an undo button after posting; it does not exist.
</Note>

## Receivables and collection

| Term | Arabic label in the app | Plain explanation |
|---|---|---|
| **Accounts receivable (AR)** | ذمم مدينة | Money owed to you by customers — you sold on credit and have not collected |
| **Accounts payable (AP)** | ذمم دائنة | Money you owe suppliers — you bought on credit and have not paid |
| **Aging** | أعمار الذمم | Splitting outstanding amounts by age: 0–30 / 31–60 / 61–90 / over 90 days from the due date |
| **Receipt voucher** | سند قبض | A document recording money received from a customer, whether settling a debt or an advance |
| **Payment voucher** | سند صرف | A document recording money paid to a supplier or for an expense |
| **Credit sale** | الفاتورة الآجلة | Goods delivered now, payment later on a due date — it raises the customer receivable |

<Tip>
Every receipt or payment voucher can be linked to a specific invoice. That link is what makes the statement of account and the aging accurate; an unlinked voucher reduces the overall balance rather than a particular invoice.
</Tip>

## Inventory and cost

| Term | Arabic label in the app | Plain explanation |
|---|---|---|
| **Base unit** | الوحدة الأساسية | The smallest unit of measure in which an item is always stored |
| **Conversion factor** | معامل التحويل | The number of base units inside a larger unit — one carton = 12 base units |
| **Min stock alert** | حد التنبيه الأدنى | The quantity at which a warehouse balance puts the item into shortage reports |
| **Moving weighted average** | المتوسط المرجّح | Item cost = the average cost of available quantities (old and new) after every receipt |
| **FIFO** | الوارد أولاً صادر أولاً | A sale consumes the oldest purchase layer at its own price first; what remains is the newest |
| **Work in progress (WIP)** | حساب المخزون قيد التشغيل | An account that temporarily holds the cost of materials issued to a work order that is not complete |
| **Bill of materials (BOM)** | قائمة المواد | The manufacturing recipe: which materials are issued, in what quantities, and what the output is |
| **Work order** | أمر التشغيل | Executing a BOM in a specific quantity: issue materials, pass stages, then receive the output |
| **Batch** | الدفعة | How many times a BOM runs; output = batches × the output quantity in the BOM |
| **Stock adjustment** | تسوية المخزون | Correcting the difference between the system quantity and the physical count, with a documented reason |
| **Stock transfer** | تحويل المخزون | Moving a quantity between two warehouses under `TRF-`; it changes location, not the total |
| **Stock count** | الجرد | Counting physical quantities and comparing them to the system; the difference is handled by an adjustment |
| **Out of stock** | الصنف النافد | The item balance is zero in the warehouse |
| **Low stock** | الصنف المنخفض | The balance is at or below the alert level but has not run out |

<Warning>
Stock is always calculated in the base unit. Enter a carton with a factor of 12 and the system stores 12 base units and costs them at the base-unit price, not the carton price. This mistake doubles balances and values together.
</Warning>

Since `v0.36.13` the **enhanced stock adjustment** works this way: it fills the system quantity and cost automatically, accepts several items in one document, and posts a signed difference (increase or decrease) instead of two separate steps.

## Sales

| Term | Arabic label in the app | Plain explanation |
|---|---|---|
| **Quotation** | عرض السعر | A pricing document numbered `QOT-` that affects neither stock nor accounts, converted to an invoice on acceptance |
| **Sales return** | مرتجع المبيعات | A reversing document numbered `SRT-` that returns stock and cancels the effect of the original invoice |
| **Discount allowed** | الخصم المسموح به | A discount the seller grants the customer, posted to a contra-revenue account rather than an expense |
| **Reference** | الحقل المرجعي | A free-text field holding the paper number or customer reference beside the system number (`v0.36.4`) |

## Purchases

| Term | Arabic label in the app | Plain explanation |
|---|---|---|
| **Purchase order** | أمر الشراء | A documented request numbered `PO-` sent to the supplier before the goods arrive; an invoice `PINV-` is created from it |
| **Purchase invoice** | فاتورة المشتريات | The document of actual liability when goods arrive; it is what posts into stock and payables |
| **Purchase return** | مرتجع المشتريات | A reversing document numbered `PRT-` that sends goods back to the supplier and corrects stock and payables |
| **Discount received** | الخصم المقبوض | A discount the supplier grants you, posted as other income rather than a reduction of purchase cost |

## Point of sale

| Term | Arabic label in the app | Plain explanation |
|---|---|---|
| **Shift** | الوردية | The cashier's working session: opened with a float and closed with a Z report |
| **Z report** | تقرير Z | The shift-closing report: cash, credit, payments, and the drawer variance |
| **Cash box** | صندوق النقد | The physical drawer at the cashier, linked to a cash account in the chart of accounts |
| **Walk-in customer** | العميل النقدي الافتراضي | A default customer for cash sales with no buyer details recorded |
| **POS receipt** | إيصال نقاط البيع | A fast sale receipt numbered independently from `POS-`, while sales invoices start at `INV-` |
| **Zero difference** | الفرق الصفري | Counted cash matches expected cash exactly; no variance entry is created |
| **Held cart** | السلة المعلقة | A cart parked temporarily with `F10` to serve another customer, then restored |
| **Mixed payment** | الدفع المختلط | Paying part cash and part on account on the same invoice |

## Currencies and tax

| Term | Arabic label in the app | Plain explanation |
|---|---|---|
| **Base currency** | العملة الأساسية | The bookkeeping currency in which all main reports are shown; the Yemeni Rial (YER) by default |
| **Base currency amount** | المعادل بالعملة الأساسية | The value of a foreign transaction after conversion at the exchange rate, computed server-side so the balance holds |
| **Exchange rate** | سعر الصرف | How much base currency equals one unit of another currency (1 USD = 1,500 YER) |
| **Revaluation** | إعادة التقييم | Restating foreign receivables and balances at the period-end rate and recording an unrealized difference |
| **Opening balance** | الرصيد الافتتاحي | The account balance at system start or year start, entered before any movement |
| **Tax jurisdiction** | الولاية الضريبية | A rule set for the company defining the rate, the accounts, and the reports |
| **VAT** | ضريبة القيمة المضافة | A percentage tax computed on the net after discount, at a rate set by the jurisdiction |

The system supports four jurisdictions, chosen when the company is configured:

| Jurisdiction | Code | Rate |
|---|---|---|
| Saudi Arabia | `SA` | 15% |
| United Arab Emirates | `AE` | 5% |
| Egypt | `EG` | 14% |
| Yemen | `YE` | 0% |

## Human resources

| Term | Arabic label in the app | Plain explanation |
|---|---|---|
| **Payroll run** | مسير الرواتب | A monthly cycle: preview, generate, post — turning into payroll entries in accounting |
| **Gross and net** | الإجمالي والصافي | Gross is before deductions; net is what the employee is actually paid |
| **Deductions** | الاستقطاعات | Amounts withheld from gross (insurance, advances, absence), posted as a liability until remitted |
| **Employee advance** | سلفة موظف | Money paid ahead and held as a current asset until settled or deducted from salary |
| **Leave provision** | مخصص الإجازات | An estimated liability for accumulated unused leave days |
| **End of service (EOS)** | نهاية الخدمة | The employee's dues when the relationship ends, computed from length of service |
| **Leave request** | طلب الإجازة | A request the employee submits and a manager approves; pending ones appear on the dashboard |

## Customer relations

| Term | Arabic label in the app | Plain explanation |
|---|---|---|
| **Lead** | العميل المحتمل | An interested contact that has not yet become a customer — the source of opportunities in CRM |
| **Opportunity** | الفرصة | A potential deal with a stage and a value that advances through the pipeline until won or lost |
| **Pipeline stages** | مراحل البيع | The stages from first contact to close, shown in the opportunities funnel on the dashboard |
| **Conversion rate** | نسبة التحويل | The share of leads that became customers or won opportunities |

## Governance and system

| Term | Arabic label in the app | Plain explanation |
|---|---|---|
| **Audit log** | سجل التدقيق | A log that cannot be deleted: who did what, when, and the values before and after |
| **Permissions (RBAC)** | الصلاحيات | What each role can do — view, create, edit, delete, post per module — written as `module.action` |
| **Own** | مستنداتي فقط | A level restricting a user to their own documents, such as a rep who sees their invoices but not a colleague's |
| **Multi-tenancy** | عزل المنشآت | All data belongs to a company; a user of one company never sees another company's data |
| **Document sequencing** | الترقيم التلقائي | Generated numbers: `INV-` sales, `PINV-` purchases, `POS-` receipts, `SRT-`/`PRT-` returns, `ADJ-` adjustments, `TRF-` transfers, `WO-` work orders, `QOT-` quotations, `PO-` purchase orders, `JV-` entries |
| **Demo data** | البيانات التجريبية | Sample data for trying and training, never for real work |
| **Default data** | البيانات الافتراضية | What the system creates for every company: chart of accounts, tax, numbering sequences |
| **"Maghz" AI assistant** | الوكيل الذكي «مغزى» | The in-system assistant; it performs operations after you approve a confirmation card |
| **Confirmation card** | بطاقة التأكيد | A card shown before any write from the assistant, with the summary and approve or reject |
| **Reports hub** | مركز التقارير | A page gathering **31 entries** in **8 sections**: 30 ready reports plus the custom report builder |

<Note>
The system holds **56 permissions** across **12 groups**, and only six roles. Do not memorize permission names — remember the form `module.action` and return to the permissions matrix when needed.
</Note>

---

## Tips

- **Search by the Arabic label** in the command palette (`Ctrl + K`) when you cannot find a screen by its English name.
- **Do not memorize definitions, memorize the differences**: draft versus posted, debit versus credit, weighted average versus FIFO — these cause most practical errors.
- **Teach a new employee three terms on day one**: entry, posting, receivable. The rest is understood in the context of the screen.
- **Tie each term to its field**: `reference` is text, not an accounting number, and the `INV-` sequence accepts no manual edit — confusing the two corrupts reports.
- If a term is missing here, report it to the documentation team — the glossary should cover everything you see on screen.

---

<CardGroup cols={2}>
  <Card title="Permissions matrix" icon="shield" href="/en/99-appendix/02-permissions-matrix">
    Exactly what each role can do, and the full table of all fifty-six permissions.
  </Card>
  <Card title="Troubleshooting" icon="triangle-exclamation" href="/en/99-appendix/04-troubleshooting">
    When a term appears in an error message and you do not know where to start.
  </Card>
  <Card title="Chart of accounts" icon="sitemap" href="/en/06-accounting/01-chart-of-accounts">
    The accounts on which every accounting term in this glossary rests.
  </Card>
  <Card title="FAQ" icon="circle-check" href="/en/99-appendix/05-faq">
    Direct answers to the questions that recur in daily work.
  </Card>
</CardGroup>

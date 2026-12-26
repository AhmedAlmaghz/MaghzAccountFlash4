---
title: "Reports Hub — The Complete Index"
sidebarTitle: "Reports Hub"
description: "A card grid that leads you to 30 ready reports plus the custom report builder, split across eight sections with unified permissions and export."
slug: "en/14-reports/02-reports-hub"
group: "Reports & Analytics"
language: "en"
created: 2026-09-12
version: "1.16.0"
author: "Ahmed Almaghz"
---

# Reports Hub — The Complete Index

![Reports hub — the card grid](../assets/reports/reports-hub.png)

<Info>
The Reports Hub (`/reports`) is the map that gathers everything readable in the system onto one screen.
Its job is to answer "where do I find the report I need?" without navigating menus — every card carries
a name, a description, and a direct route you can bookmark.
</Info>

- **Access:** Sidebar ← Reports (`/reports`)
- **Permissions:** `reports.view` to view the hub, `reports.export` to export, `reports.custom` for the report builder
- **Content:** 30 ready reports + a custom report builder = **31 entries** in the index

<Note>
The badge in the hub header shows the number of reports **available to your role**, not thirty. An
administrator sees 31, an accountant sees what their permissions allow, and a viewer sees fewer — the
number itself is information about your permissions.
</Note>

---

## The index map

```mermaid
mindmap
  root((31 entries))
    Finance 10
      Balance sheet
      Trial balance
      General ledger
      Profit analysis
      Detailed journals
      Detailed vouchers
      Detailed cash boxes
      Asset depreciation
      Customer statement
      Supplier statement
    Sales 4
      Sales analysis
      Detailed sales
      Commissions
      Rep performance
    Purchases 1
      Detailed purchases
    Inventory 7
      Detailed inventory
      Inventory analysis
      Low stock alert
      Stock movement
      Stock valuation
      Item ledger
      Stock difference
    Manufacturing 2
      Production variance
      Production cost
    Human resources 3
      Payroll
      Attendance
      End of service
    Customer relations 2
      Lead conversion
      Opportunity pipeline
    Legal and custom 2
      Invoice details
      Report builder
```

---

## The eight sections in `catalog.ts`

| Section | Identifier | Count | What it covers |
|---|---|---|---|
| Finance | `finance` | 10 | Balance sheet, trial balance, ledger, profitability, journals and vouchers and cash boxes, depreciation, party statements |
| Sales | `sales` | 4 | Analysis, detail, commissions, rep performance |
| Purchases | `purchases` | 1 | Detailed purchases |
| Inventory | `inventory` | 7 | Analysis, alert, movement, valuation, item ledger, differences, detail |
| Manufacturing | `manufacturing` | 2 | Production variance, production cost |
| Human resources | `hr` | 3 | Payroll, attendance, end of service |
| Customer relations | `crm` | 2 | Lead conversion, opportunity pipeline |
| Legal and custom | `legal` | 2 | Invoice details, custom report builder |

<Warning>
The section map is read from `REPORT_SECTION_ORDER` in the code and appears in this order in the hub.
Do not rely on memory for the ordering — the count of 30 does not change, but the card you are looking
for may sit in a section you did not expect (the customer statement, for example, is in **Finance**,
not Sales).
</Warning>

---

## The thirty reports

### Finance (10)

| Report | Route | What it shows |
|---|---|---|
| Balance sheet | `/accounting/balance` | Financial position: assets, liabilities, and equity at a date |
| Trial balance | `/reports/trial-balance` | Every account's debit and credit balance with a balance check |
| General ledger | `/reports/general-ledger` | Every movement on the accounts with a running balance |
| Profit analysis | `/reports/profit-analysis` | Profitability by product and period from actual invoices |
| Detailed journals | `/reports/journal-detailed` | Every journal line with account, debit, credit, and reference |
| Detailed vouchers | `/reports/vouchers-detailed` | Receipt and payment vouchers and their details |
| Detailed cash boxes | `/reports/cash-boxes-detailed` | Movement and balance for every cash box |
| Asset depreciation | `/reports/fixed-assets-depreciation` | The straight-line depreciation schedule under IAS 16 |
| Customer statement | `/reports/customer-statement` | Customer balances with receivables aging 0-30 / 31-60 / 61-90 / 90+ |
| Supplier statement | `/reports/supplier-statement` | Supplier balances with payables aging |

![Trial balance — every account with its debit, credit, and balance](../assets/reports/trial-balance-report.png)

### Sales (4)

| Report | Route | What it shows |
|---|---|---|
| Sales analysis | `/reports/sales-analysis` | Period revenue with a breakdown by customer and product |
| Detailed sales | `/reports/sales-detailed` | Every invoice line: item, quantity, price, and tax |
| Commissions | `/reports/sales-commission` | Rep commissions computed from invoices |
| Rep performance | `/reports/rep-performance` | Reps compared by revenue, count, and achievement rate |

![Rep performance — reps compared by revenue, count, and achievement rate](../assets/reports/rep-performance.png)

### Purchases (1)

| Report | Route | What it shows |
|---|---|---|
| Detailed purchases | `/reports/purchases-detailed` | Purchase invoice lines, suppliers, and prices |

![Detailed purchases — purchase invoice lines, suppliers, and prices](../assets/reports/purchases-detailed.png)

### Inventory (7)

| Report | Route | What it shows |
|---|---|---|
| Detailed inventory | `/reports/inventory-detailed` | Items, warehouses, quantities, and values |
| Inventory analysis | `/reports/inventory-analysis` | Each item's status: good / low / out |
| Low stock alert | `/reports/low-stock-alert` | Items that reached the minimum alert threshold |
| Stock movement | `/reports/stock-movement` | The in and out log for every item |
| Stock valuation | `/reports/stock-valuation` | Inventory value at cost per item and warehouse |
| Item ledger | `/reports/inventory-item-ledger` | A single item's movement with a running balance |
| Stock difference | `/reports/stock-diff` | Count differences between system quantity and actual quantity |

![Stock movement — every in and out per item and warehouse](../assets/reports/stock-movement.png)

### Manufacturing (2)

| Report | Route | What it shows |
|---|---|---|
| Production variance | `/reports/manufacturing-variance` | The gap between standard and actual cost for work orders |
| Production cost | `/reports/production-cost` | A work order's cost split across materials, labour, and energy |

![Production cost — materials, labour, and overhead per finished batch](../assets/reports/production-cost.png)

### Human resources (3)

| Report | Route | What it shows |
|---|---|---|
| Payroll | `/reports/payroll` | Payroll runs and net deductions |
| Attendance | `/reports/attendance` | Check-in, check-out, and lateness for every employee |
| End of service | `/reports/end-of-service` | Computed end-of-service entitlements |

![Attendance report — presence, absence, and lateness per employee](../assets/reports/attendance-report.png)

### Customer relations (2)

| Report | Route | What it shows |
|---|---|---|
| Lead conversion | `/reports/lead-conversion` | The rate of converting leads into opportunities |
| Opportunity pipeline | `/reports/opportunity-pipeline` | The distribution of opportunities and values across sales stages |

![Opportunity pipeline — open opportunities by stage and expected value](../assets/reports/opportunity-pipeline.png)

### Legal and custom (2)

| Report | Route | What it shows |
|---|---|---|
| Invoice details | `/reports/doc-invoices` | Invoice documents with their full data and paper reference |
| Custom report builder | `/reports/custom-builder` | Build a report from system tables (hidden without `reports.custom`) |

---

## Choosing the right report

```mermaid
flowchart LR
    A["What is the question?"] --> B{"An accounting figure?"}
    B -->|Yes| C["Trial balance or general ledger"]
    B -->|No| D{"An external party?"}
    D -->|Customer| E["Customer statement + aging"]
    D -->|Supplier| F["Supplier statement"]
    D -->|No| G{"Inventory?"}
    G -->|Yes| H["Valuation, alert, or movement"]
    G -->|No| I{"Sales?"}
    I -->|Yes| J["Sales analysis or performance"]
    I -->|No| K["The custom report builder"]
```

| If your question is | Start with this report |
|---|---|
| "Are the books balanced?" | Trial balance |
| "Who owes me, and how much?" | Customer statement — the 90+ bucket first |
| "Who do I pay, and when?" | Supplier statement |
| "What is about to run out?" | Low stock alert — daily |
| "What is the warehouse worth?" | Stock valuation |
| "Which product actually earns?" | Profit analysis |
| "Who is my best rep?" | Rep performance |
| "Where did this journal entry go?" | Detailed journals, then the general ledger |
| "There is no ready report for my question" | The custom report builder |

<Tip>
A practical rule: every report in this list reads **posted documents only**. If you look for a number
in a report and cannot find it, look for it in unposted documents first — not in the report.
</Tip>

---

## Unified export

Every report shares the same mechanism, so you learn it once:

<Steps>
  <Step title="Set the filters">
    Period, branch, warehouse, customer, or status — whatever the report's toolbar offers.
  </Step>
  <Step title="Review the result on screen">
    Do not export a table you have not read; exporting is faster than discovering an error in a file
    already sent to a customer.
  </Step>
  <Step title="Click Export">
    Requires `reports.export`; without it the button appears disabled.
  </Step>
  <Step title="Check the header">
    Company name + report name + creation date. If the period differs from what you expected, export again.
  </Step>
</Steps>

| Format | Use |
|---|---|
| Excel (`.xlsx`) | Further analysis, pivot tables, internal sharing |
| PDF | A formal send to a customer, supplier, or third party, with RTL support |
| HTML | Quick sharing that opens in any browser with no software |

- The file name is derived from the report and the date, for example `SalesAnalysis_2026-09-12`.
- The file carries the unified report identity (`useReportBranding`): the company logo and name.
- The export honours the applied filters and never goes beyond them.

---

## The custom report builder

![The custom report builder](../assets/reports/custom-builder.png)

With `reports.custom` you build your own report from system tables without writing a query:

| Step | What you do |
|---|---|
| Choose the table | Sales invoices, purchase invoices, products, customers, suppliers |
| Choose the columns | Each table has a predefined set of columns |
| Review the results | A paginated table with navigation buttons |
| Export | Excel, PDF, or HTML through the unified mechanism |

The columns are predefined per table on purpose: there are no free queries, so the builder cannot
expose data outside your permissions. The report enforces company isolation automatically — you see
your company's data only, whatever your role.

<Note>
The card is completely hidden from anyone without `reports.custom` — it does not appear disabled. A
missing card means a missing permission, not a fault in the hub.
</Note>

---

## Common errors

| Situation | Cause | Fix |
|---|---|---|
| "You do not have permission to view this page" | Your role lacks `reports.view` | Ask for it on the Roles page |
| The builder card is not visible | Your role lacks `reports.custom` | Request the custom reports permission |
| The export buttons are disabled | Your role lacks `reports.export` | Request the export permission |
| The PDF export does not open | A pop-up blocker in an old browser, or an old Android build | Refresh the page on web; update the app on Android |
| A customer statement is empty although invoices exist | The statement shows unpaid, non-cancelled balances only | Check the payments and the invoice status |
| The count in the badge is below 30 | Some permissions are not granted to your role | This is correct behaviour; see the permissions matrix |
| Count differences do not appear | No posted count adjustments in the period | Check Inventory ← Adjustments |

<AccordionGroup>
  <Accordion title="Why 30 reports and not 31?" icon="calculator">
    Because 30 counts the ready reports only. The custom report builder is one extra entry in the
    index, making 31 — but it is a building tool, not a predefined report.
  </Accordion>

  <Accordion title="Why is the customer statement in the Finance section?" icon="sitemap">
    Because it is a receivables report, not a sales report: it reads balances, payments, and due dates,
    and works on the same accounting logic as the ledger. Sales reads lines; Finance reads balances.
  </Accordion>

  <Accordion title="Can I save a custom report for my colleagues?" icon="users">
    No. A custom report remains available to you alone in your account and follows your permissions
    when opened. To share a result, export it as a file — export is the approved sharing method.
  </Accordion>

  <Accordion title="Can a report appear with no data?" icon="triangle-exclamation">
    Yes, and it is not a fault. A report laid out as a table with no rows means "no movements matching
    the filters", not "no movements in the system". Widen the period or remove the filter before judging.
  </Accordion>
</AccordionGroup>

---

## Tips

- **A weekly routine**: low stock alert at the start of the week, customer statement midweek, profit
  analysis at the end.
- **Bookmark the routes**: every card has a direct route (`/reports/...`) you can save in the browser.
- **Export PDFs for customers**: a statement as PDF is a better formal reference than a screenshot.
- **Try the builder before requesting development**: many needs are met with one column set and one filter.
- **Do not compare two reports with different filters**: match period, branch, and warehouse first.

---

<CardGroup cols={2}>
  <Card title="Dashboard" icon="chart-line" href="/en/14-reports/01-dashboard">
    Indicators and analytical charts on one screen before you go into the detail.
  </Card>
  <Card title="Financial reports" icon="calculator" href="/en/06-accounting/04-financial-reports">
    Balance sheet, income statement, and trial balance — the full accounting detail.
  </Card>
  <Card title="Accounting standards" icon="list-check" href="/en/06-accounting/05-financial-controls">
    The validation rules that keep what you read in the reports genuinely balanced.
  </Card>
  <Card title="Permissions matrix" icon="shield" href="/en/99-appendix/02-permissions-matrix">
    Who sees which report and who exports it — the full table for every role.
  </Card>
</CardGroup>

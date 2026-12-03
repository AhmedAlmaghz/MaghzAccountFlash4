---
title: "Dashboard — The Launch Screen"
sidebarTitle: "Dashboard"
description: "Indicators and analytical charts from every module on one screen, with period filters, comparison, change percentages, and export."
slug: "en/14-reports/01-dashboard"
group: "Reports & Analytics"
language: "en"
created: 2026-09-12
version: "0.36.18"
author: "Ahmed Almaghz"
---

# Dashboard — The Launch Screen

![Main dashboard with KPIs and charts](../assets/reports/dashboard.png)

<Info>
The dashboard is the first screen you see after signing in, at the `/` route. Its job is to answer two
questions in five seconds: **how is the business doing right now?** and **where is the problem that
deserves my attention today?** Every number here is read from posted movements in the modules, not
computed somewhere else — what you see on a card is the same figure you find in its detailed report.
</Info>

- **Access:** The launch screen after login (`/`)
- **Permissions:** `reports.view` to view, `reports.export` to enable the export buttons
- **Audience:** The owner and manager first, then the accountant during daily review

---

## Where the numbers come from

Every card and every chart reads from a single source. Nothing is recomputed in the interface, and
drafts are never read.

```mermaid
flowchart LR
    A["Posted sales invoices"] --> D["Dashboard engine"]
    B["Posted purchase invoices"] --> D
    C["Journal entries — cash and expenses"] --> D
    E["Stock movements and valuation"] --> D
    F["CRM leads and opportunities"] --> D
    G["Work orders and payroll"] --> D
    D --> H["KPI cards"]
    D --> I["8 analytical charts"]
    D --> J["Alerts card"]
    H --> K["A click takes you to the detail"]
    I --> K
    J --> K
```

<Note>
Filtering happens at the source level, not the chart level: when you choose "This month", every number
is fetched again under that constraint. That is why cards and charts change together — no card updates
while a chart stays on its old period.
</Note>

---

## Roles and permissions

| Role | View | Export |
|---|---|---|
| `super_admin` / `admin` | Yes | Yes |
| `manager` | Yes | Yes |
| `accountant` | Yes | Yes |
| `sales_rep` | Yes | No |
| `viewer` | Yes | No |

Anyone without `reports.view` sees an explicit "You do not have permission to view this page" message
with an icon, not a blank screen. Export buttons appear disabled — not hidden — because a missing
button suggests a fault.

---

## The filter bar

| Filter | Options | Notes |
|---|---|---|
| **Period** | Today / Week (last 7 days) / Month (current month) / Year (current year) / Custom | Default: current month |
| **From — To** | Two date fields | They appear only when "Custom" is selected; if left empty, the last 30 days are used |
| **Compare with previous** | A checkbox | Computes a previous period of the same length and adds the change percentage and a direction arrow to the cards |
| **Reset filters** | A button | Returns the period to "Month" and turns the comparison off |

<Tip>
"Compare with previous" is not decoration: it is the difference between "sales are 320 thousand" and
"sales are 320 thousand, up 12% from last month". Turn it on before any review meeting.
</Tip>

---

## KPI cards

A four-column grid, and most cards are **clickable** — they take you straight to the source of the number.

| Card | Content | Comparison | On click |
|---|---|---|---|
| Total revenue | The sum of non-cancelled sales invoices in the period | Yes (percentage) | Sales invoices |
| Total expenses | The sum of non-cancelled purchase invoices in the period | Yes (percentage) | Income statement |
| Net profit | Revenue − expenses | Yes (percentage) | Profit analysis |
| Invoice count | The number of sales invoices in the period | No | Sales invoices |
| Product count | Active products | No | Products |
| Customer count | Total customers | No | Customers |
| Supplier count | Total suppliers | No | Suppliers |
| Employee count | Total employees | No | Employees |

<Warning>
Revenue and expenses are computed from actual invoices only, and the `cancelled` status is excluded
entirely. A cancelled invoice is neither deducted twice nor counted as zero — it is dropped from both
sides, which explains why the invoice count can fall without the total changing.
</Warning>

### Customer relationship indicators

| Indicator | Meaning |
|---|---|
| Total leads | The number of lead records |
| Open opportunities | Opportunities that are neither won nor lost |
| Pipeline value | The sum of the open opportunities' values |
| Conversion rate | (Open opportunities ÷ leads) × 100 |
| Deals won | The number of opportunities closed successfully |
| Deals lost | The number of opportunities closed without success |
| Average deal size | The average value of the won deals |

### Other module indicators

| Section | Indicators |
|---|---|
| **Manufacturing** | Total work orders, in planning, completed, total production costs |
| **Purchases** | Purchase order count, pending orders, total purchase value, outstanding payables |
| **Inventory** | Inventory value, low-stock items, warehouse count, stock movement count |
| **HR** | Total employees, active among them, pending leave requests, total payroll |

<Note>
Extra sections are hidden automatically when their data is unavailable. A service business with no
manufacturing does not see manufacturing cards — the list takes shape from your actual activity, not
from fixed settings.
</Note>

---

## The eight charts

| Chart | Type | What it shows | Operational note |
|---|---|---|---|
| Revenue vs. expenses | Grouped bars | Sales and purchases by month | If the period is 60 days or less it switches to a **daily breakdown**; empty months appear as zero |
| Top 5 products by sales | Bars | Products by invoice line value | Descending order, cancelled excluded |
| Receivables aging | Bars | Outstanding receivables in 0-30 / 31-60 / 61-90 / 90+ buckets | Uses the due date and excludes paid and cancelled invoices |
| Cash flow | Bars (in/out) | Cash account movement from journal entries | Detects accounts **by name**: "cash box", "cash", "treasury", or `cash`/`treasury` |
| Sales vs. purchases trend | Dual lines | The last 30 days of the selected period | Daily |
| Profit trend | Lines | Sales − purchases per day | Derived from the previous chart |
| Product category share | Pie and percentages | The distribution of inventory value (quantity × cost) across categories | The top 6 categories; the rest go to "Uncategorized" |
| Opportunity funnel | Funnel | The distribution of opportunities and their value across sales stages | From the CRM module |

<Warning>
The cash flow chart is the one most exposed to silent error: if your cash accounts are named
"National Bank" or "1130" only, the chart will not find them and will show zero — which is not a real
zero. Rename them to include one of the words above.
</Warning>

---

## Alerts and quick actions

The **alerts card** (bottom left). Every line is a link that takes you to where the issue is handled:

| Alert | What it means | Takes you to |
|---|---|---|
| Low stock | Items that reached the minimum alert threshold in any warehouse | Products |
| Overdue invoices | Invoices past their due date and not fully paid | Sales invoices |
| Old debts (90+ days) | Receivables older than 90 days in the aging report | Customer statement |
| Employees | Total employees | Employees |

The **quick actions card**: new sales invoice, new journal entry, new product, new customer — four
buttons that shorten the path to the most frequent operations.

---

## Export

Three buttons in the dashboard header, requiring `reports.export`:

| Button | Output |
|---|---|
| Export Excel | An `.xlsx` file with the KPI table (indicator, value): revenue, expenses, net profit, invoice count, product count, customer count |
| Export PDF | A PDF with the same table plus a company name header and the report date |
| Export HTML | An HTML file ready to share in the same formatting |

- The file name follows the pattern `Dashboard_YYYY-MM-DD`.
- The header carries the active company name, and page direction follows the interface language (RTL/LTR).
- The export reflects the filters applied at the moment you click, not the dashboard's default settings.

---

## Common errors

| Situation | Cause | Fix |
|---|---|---|
| "You do not have permission to view this page" | Your role lacks `reports.view` | Ask for it on the Roles page |
| The export buttons are greyed out | Your role lacks `reports.export` | Request the export permission |
| No data | No movements in the selected period | Widen the period to "Year" or click "Reset filters" |
| The cash flow chart is zero | The cash account names do not match the detection words | Rename them to include "cash box", "cash", or "treasury" |
| The comparison percentage does not appear | The option is off, or the previous period was zero | Enable it; there is no percentage on a zero base |
| Net profit is negative despite good sales | Purchases are counted in full within the period | Review when purchase invoices were posted and their dates |

<AccordionGroup>
  <Accordion title="Why do the dashboard figures differ from the sales analysis report?" icon="calculator">
    Because each screen has its own scope. The dashboard reads non-cancelled invoices in the selected
    period, while the report may filter by customer, product, or status. Match the filters first, then
    compare — never compare a filtered number with a comprehensive one.
  </Accordion>

  <Accordion title="Do drafts appear on the dashboard?" icon="file-invoice">
    No. Every card and every chart reads posted documents only, and cancelled ones are excluded. A
    draft does not become a visible number until it is posted — this protects the reports from
    unapproved work in progress.
  </Accordion>

  <Accordion title="Why does the manufacturing section sometimes disappear?" icon="industry">
    Because extra sections are hidden when their data is missing, not when your permission is missing.
    If you manage work orders and do not see the section, check for posted orders in the period — not
    your permissions.
  </Accordion>

  <Accordion title="Can I save a particular filter setup?" icon="filter">
    Filters reset to "current month" on every visit by default, and that is deliberate so you never
    mistake current numbers for an old period. Use a preset or the "Custom" button to rebuild a fixed
    range when you need one.
  </Accordion>
</AccordionGroup>

---

## Practical tips

- **Start your day with the "Today" filter**: yesterday's movement exposes an entry error before it
  grows at month end.
- **Review receivables aging weekly**: the 90+ bucket is a collections call list, not a reporting figure.
- **Click the cards**: the dashboard is a starting point; a number without its detail hides the cause.
- **Compare seasons**: "Custom" lets you compare Ramadan against the back-to-school peak precisely.
- **Do not export before setting the period**: an Excel file with the wrong date is worse than no file.

---

<CardGroup cols={2}>
  <Card title="Reports hub" icon="table-columns" href="/en/14-reports/02-reports-hub">
    The full index: 30 ready reports with each one's route and when to use it.
  </Card>
  <Card title="Financial reports" icon="chart-line" href="/en/06-accounting/04-financial-reports">
    Trial balance, income statement, and statement of financial position — the detail behind the profit cards.
  </Card>
  <Card title="Journal entries" icon="file-invoice" href="/en/06-accounting/02-journal-entries">
    The source of the cash and expense movement the cash flow chart reads.
  </Card>
  <Card title="Permissions matrix" icon="shield" href="/en/99-appendix/02-permissions-matrix">
    Who sees the dashboard and who exports it — the full table for every role.
  </Card>
</CardGroup>

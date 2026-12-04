---
title: "Reports & Analytics"
sidebarTitle: "Reports"
description: "The dashboard and the reports hub: 30 ready reports plus a custom report builder, with precise permissions and one consistent export."
slug: "en/14-reports/index"
group: "Reports & Analytics"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Reports & Analytics

![Reports hub — the available reports](../assets/reports/reports-hub.png)

<Info>
**Reports do not create data — they reveal it.** Every report in the system reads from the same entries and
movements the modules produced, so no report "computes" a figure differently from the ledger.
</Info>

- **Access:** Sidebar ← Reports (`/reports`)
- **Permissions:** `reports.view` to view, `reports.export` to export, `reports.custom` for the custom report builder

---

## Two starting points

<CardGroup cols={2}>
  <Card title="Dashboard" icon="chart-line" href="/en/14-reports/01-dashboard">
    The launch screen: KPIs and charts from every module, with period filters and comparison.
  </Card>
  <Card title="Reports hub" icon="columns" href="/en/14-reports/02-reports-hub">
    A grid of cards that takes you straight to any report, grouped by module.
  </Card>
</CardGroup>

---

## The map of thirty reports

The reports are spread across eight sections in `catalog.ts` — and that split is what you see in the hub:

| Section | Count | Examples |
|---|---|---|
| **Finance** (`finance`) | 10 | Trial balance, general ledger, profit analysis, detailed entries, receipt and payment vouchers, cash boxes, asset depreciation |
| **Sales** (`sales`) | 4 | Sales analysis, detailed sales, commissions, rep performance |
| **Purchases** (`purchases`) | 1 | Detailed purchases |
| **Inventory** (`inventory`) | 7 | Stock analysis, low stock alert, stock movement, valuation, item ledger, count differences, detailed inventory |
| **Manufacturing** (`manufacturing`) | 2 | Manufacturing variance, production cost |
| **HR** (`hr`) | 3 | Payroll, attendance, end of service |
| **CRM** (`crm`) | 2 | Lead conversion, opportunity pipeline |
| **Legal/custom** (`legal`) | 2 | Document statements, custom report builder |

<Note>
**30 ready reports + a custom report builder = 31 entries** in the catalog. The number on the hub badge is how
many reports are available to your role — it may be under 30 if some permissions are not assigned to you.
</Note>

---

## How export works

Every report shares the same export mechanism — learn it once, it works everywhere:

<Steps>
  <Step title="Set the filters">
    Period, branch, warehouse, or customer — depending on the report.
  </Step>
  <Step title="Check the result">
    Do not export before you are sure the figures mean what you expect.
  </Step>
  <Step title="Click Export">
    It requires `reports.export` — without it the button appears disabled.
  </Step>
  <Step title="Open the file">
    The export honours the applied filters exactly — it never exports "everything".
  </Step>
</Steps>

<Warning>
**Export respects the filters, it does not override them.** If you export a report with one period set and then
reopen it to change the period, the next export reflects the new period. Always check the file header.
</Warning>

---

## The custom report builder

With `reports.custom` you can build your own report:

| Step | What you do |
|---|---|
| **Choose the source** | The available tables (entries, invoices, items, movements...) |
| **Choose the columns** | Exactly what you want to see — no redundant columns |
| **Add a condition** | Filter by period, status, or any field |
| **Group** | Group by a column (customer, month, warehouse...) with an aggregate function |
| **Save** | The report stays available to you in the hub |

---

## Key rules

<AccordionGroup>
  <Accordion title="Figures are read from the ledger, not recalculated" icon="calculator">
    If a figure in a report is wrong because of bad data, the fix is in the data, not the report. Every report
    reflects what was actually posted.
  </Accordion>

  <Accordion title="Drafts do not appear in reports" icon="file-invoice">
    Unposted invoices and entries **do not enter** any financial report. This is deliberate: reports reflect
    only approved accounting reality.
  </Accordion>

  <Accordion title="Permissions hide the cards" icon="shield">
    Anyone without `reports.custom` does not see the builder card at all — it is not shown disabled. And the
    dashboard shows an explicit message to anyone without `reports.view`.
  </Accordion>

  <Accordion title="Reports are isolated per company" icon="building">
    Every report reads the active company's data only. Switch the company in the header to see the other
    entity's figures.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Dashboard" icon="chart-line" href="/en/14-reports/01-dashboard">
    KPIs and analytical charts on a single screen.
  </Card>
  <Card title="Reports hub" icon="columns" href="/en/14-reports/02-reports-hub">
    The full catalog with the route to every report.
  </Card>
</CardGroup>

---
title: "POS Settings and Reports — Behaviour Keys and Sales Analysis"
sidebarTitle: "Settings and Reports"
description: "Configuring the seven pos.* keys that set cashier behaviour, then reading POS sales with ready periods, filters, grouping, and Excel, PDF, and HTML export."
slug: "en/10-pos/03-settings-reports"
group: "Point of Sale (POS)"
language: "en"
created: 2026-09-12
version: "1.15.0"
author: "Ahmed Almaghz"
---

# POS Settings and Reports — Behaviour Keys and Sales Analysis

![POS settings](../assets/pos/settings.png)

<Info>
Two complementary pages: settings decide **how** the cashier behaves (auto-print, price editing,
discount, negative stock), and reports tell you **what happened** at the registers. Set the first before
the first shift, and read the second every week — together they turn POS from a cash drawer into a data
source.
</Info>

- **POS settings:** `/pos/settings` — per-company settings under the `pos.*` keys
- **POS reports:** `/pos/reports` — `reports.view` to view, `reports.export` to export
- **Storage:** text values in the `settings` table, with boolean keys as `true` / `false`

---

## POS settings

Every key here applies the moment it is saved, to every cashier screen in the company — no restart and no
deployment.

| Key | Setting | Description |
|---|---|---|
| `pos.defaultCashBoxId` | Default cash box | Pre-selected in the shift opening dialog |
| `pos.defaultWalkInCustomerId` | Default walk-in customer | Used for pure cash sales with no customer selected |
| `pos.receiptFooter` | Receipt footer text | A free line printed at the bottom of every 80mm receipt |
| `pos.autoPrint` | Auto-print | Prints the receipt as soon as payment succeeds, with no click |
| `pos.allowPriceEdit` | Allow price editing | **Off by default** — register safety |
| `pos.allowDiscount` | Allow discount | Entering a discount percentage on a cart line — **on by default** |
| `pos.allowNegativeStock` | Allow negative stock | Selling a product with zero stock — **off by default** |

<Note>
`pos.defaultWalkInCustomerId` must point to a live customer. If the saved customer was deleted or
deactivated, the system refuses the cash sale with "Set the default cash customer in POS settings" instead
of creating a phantom customer.
</Note>

### Each key's effect on cashier behaviour

```mermaid
flowchart LR
    A["Save a pos.* key"] --> B["The company settings table"]
    B --> C["The cashier screen reads the setting"]
    C --> D{"Which key"}
    D -->|autoPrint| E["The print window opens by itself"]
    D -->|allowPriceEdit| F["The price field unlocks or locks"]
    D -->|allowDiscount| G["The discount field appears or hides"]
    D -->|allowNegativeStock| H["A zero tile becomes tappable or disabled"]
```

| Key | When enabled | When disabled |
|---|---|---|
| Auto-print | The print window opens after every successful payment | The cashier prints manually from "Reprint last receipt" |
| Price editing | The cashier edits the unit price on a cart line | The price is locked to the selling price in the product catalog |
| Allow discount | A discount percentage can be entered per line | The discount field is hidden and the price cannot be reduced |
| Negative stock | Scanning works, zero tiles are tappable, and the sale deducts below zero | The tile is greyed out and scanning rejects the product |

### Recommended settings by business type

| Environment | Suggested setup |
|---|---|
| High-turnover pharmacy or grocery | Auto-print ✓ · price edit ✗ · discount ✗ · negative stock ✗ |
| Clothing store | Auto-print ✓ · discount ✓ · price edit ✗ (manager only, through their operational permissions) · negative stock ✗ |
| Restaurant or cafeteria | Negative stock ✓ (count later) · discount ✓ |

<Warning>
`pos.allowPriceEdit` and `pos.allowNegativeStock` open real holes: the first allows cutting the price at
the register, the second sells goods that are not there. Enable neither without a clear management
decision and a periodic review of the sales and stock reports.
</Warning>

---

## POS reports

![POS reports](../assets/pos/reports.png)

The report reads from **real sales invoices flagged POS**, so it matches any general sales report for the
same period. Cancelled invoices are excluded from every aggregation.

### Ready periods

Today / this week / this month / this year / all — the report reloads on every change.

### Filters

| Filter | Matches |
|---|---|
| Payment method | Cash / credit |
| Cashier | By name, through a text search |
| Product | By product name in the invoice lines |
| Customer | By customer name; a cash sale appears under the default customer's name |

### Group by

The "group by" option reshapes the report entirely — it turns a transaction log into a decision tool:

| Grouping | What you see |
|---|---|
| None (detailed) | Every receipt as its own row with its number, date, and cashier |
| Day | Total sales per day |
| Shift | Each shift as a row: invoice count, cash, credit |
| Cashier | Each cashier's performance in the period |
| Product | Sales by quantity and value per product |
| Payment method | The cash/credit split |

<Note>
The "product" filter aggregates at the **line** level, and a receipt is counted once when aggregating
invoices so it is not doubled. This means the summed sales of two products on one invoice can exceed the
invoice count — correct behaviour.
</Note>

### Sorting and export

- **Sorting:** by date (default), total, or cashier, ascending or descending.
- **Export:** Excel, PDF, and HTML with the same data displayed after filters and grouping, with the company identity header (logo and name from report settings).
- **The export button appears only** for holders of `reports.export`.

### Detailed report columns

| Column | Description |
|---|---|
| Receipt number | `POS-000123` |
| Date / time | The moment of the sale |
| Cashier | The owner of the shift |
| Customer | Or "walk-in customer" |
| Products | The line names |
| Cash / credit | The payment split |
| Total | The invoice total |

---

## A usage example

You want to know this month's best products and who sells them:

<Steps>
  <Step title="Pick the period">
    Open reports and choose **this month**.
  </Step>
  <Step title="Group by product">
    "Group by": **product**, then sort descending by total.
  </Step>
  <Step title="Export for purchasing">
    Export to Excel and send it to purchasing for order planning — the same figures the cashier saw at the sale.
  </Step>
</Steps>

To spot a cashier shortfall: "group by": **cashier**, then compare the cash collected against the variance
column on the shifts screen. The report gives you the total, and shifts give you the variance per shift —
together they reveal the pattern.

---

## Fixed rules

- **One source of truth:** the POS report and the general sales report read the same table, so any difference between them means a different filter, not different data.
- **Cancelled invoices are excluded** from every aggregation and from export.
- **Settings are per company, not per device:** a device that loaded settings before a save needs a refresh (F5) to see them.
- **Export is permission-gated:** there is no export button for anyone without `reports.export`, even if they can see the report.

---

## Common errors and fixes

| Problem | Cause | Fix |
|---|---|---|
| The report is empty | No POS sales in the period | Widen the period to "all" to check |
| The export button does not appear | `reports.export` is not granted | Review the user's role in role management |
| Cashier names show as "unknown" | An old invoice with no linked user | Ignore it for old periods — new shifts are always linked |
| Settings do not apply on another device | That device loaded settings before the save | Refresh the cashier screen (F5) |
| Product totals exceed the invoice count | Grouping at the line level, not the invoice level | Correct behaviour — an invoice with several products is counted per product |

<AccordionGroup>
  <Accordion title="Can I hide a column or reorder columns?" icon="columns">
    The report table follows the unified table pattern: show and hide columns, filter per column, and sort,
    with your preferences saved. Set it once and it stays as you left it.
  </Accordion>
  <Accordion title="Why does the payment-method figure differ from shift sales?" icon="calculator">
    The payment method report splits the **invoice total** into cash and credit, while the shift measures
    only **the cash that entered the drawer**. A mixed invoice appears partly on credit in the report, and
    its cash rises only by the cash portion.
  </Accordion>
</AccordionGroup>

---

<Tip>
When you open a new branch, set the default cash box, the default walk-in customer, and the receipt footer
**before** the first shift. Changing them after selling starts works, but you will end up with two
different receipt designs in the same log.
</Tip>

---

<CardGroup cols={2}>
  <Card title="Shifts" icon="clock-rotate-left" href="/en/10-pos/02-shifts">
    The difference between a grouping report and a drawer variance — and why the accountant needs both.
  </Card>
  <Card title="Reports Hub" icon="chart-line" href="/en/14-reports/02-reports-hub">
    The central reports that merge POS with sales and purchases.
  </Card>
  <Card title="VAT settings" icon="percent" href="/en/04-settings/03-vat">
    The tax rate the cashier reads when computing the cart total.
  </Card>
  <Card title="Treasury and accounts" icon="coins" href="/en/06-accounting/03-vouchers">
    Binding cash boxes to the GL accounts that posting requires.
  </Card>
</CardGroup>

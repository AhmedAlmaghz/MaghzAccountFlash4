---
title: "Point of Sale — Module Guide"
sidebarTitle: "Point of Sale"
description: "A hybrid barcode and touch cashier screen that creates real, instantly posted sales invoices, tied to cash box shifts and GL accounts."
slug: "en/10-pos/index"
group: "Point of Sale (POS)"
language: "en"
created: 2026-09-12
version: "0.36.18"
author: "Ahmed Almaghz"
---

# Point of Sale — Module Guide

![Full-screen cashier terminal](../assets/pos/terminal.png)

<Info>
POS is not a parallel sales system. Every sale here creates a **real sales invoice** in the
`sales_invoices` table flagged `is_pos = true`, and its entry posts and its stock is deducted in the
same instant. The only difference from a regular sales invoice is **the interface and the speed of the
cycle**: one screen, a barcode, payment, a thermal receipt — then the shift closes and the drawer is
reconciled.
</Info>

- **Routes:** `/pos` for the terminal, `/pos/shifts` for shifts, `/pos/settings` for settings, `/pos/reports` for reports
- **Permissions:** `pos.view`, `pos.create`, `pos.edit`, `pos.delete`, `pos.post`, `pos.own` — plus `reports.view` and `reports.export` for reports
- **Layout:** the cashier screen runs **outside the app shell** with no sidebar and no header; the other pages render inside the shell

---

## When to use POS instead of a sales invoice

| Criterion | POS | Regular sales invoice |
|---|---|---|
| Selling style | Instant sale in front of the customer | A phone order, a contract, or a supply |
| Entry speed | Barcode or a single tap | A full form with many fields |
| Posting | Instant at payment — no draft | Draft, then manual posting |
| Numbering | `POS-` with six zero-padded digits | `INV-` |
| Printing | 80mm thermal receipt | A4 document |
| Shift link | Mandatory — every sale belongs to a shift | Not linked |
| Storage | `sales_invoices` with `is_pos = true` and `shift_id` | The same table without those two fields |

<Note>
Because the operation is a complete sales invoice, it appears in sales reports, receivables aging, and the
income statement exactly like any other invoice. Do not build separate POS-only reports — always compare
against the general sales report for the same period; the two must match.
</Note>

---

## The sale lifecycle

The mandatory path from opening the drawer to the closing report. No step can be skipped: selling is
locked without a shift, and closing is locked without a physical count.

```mermaid
flowchart LR
    A["Open shift: cash box + opening float"] --> B["Scan a barcode or tap a tile"]
    B --> C["Cart: quantities and line discount"]
    C --> D{"Payment method"}
    D -->|Cash| E["Take cash and compute change"]
    D -->|Credit| F["Pick a registered customer"]
    D -->|Mixed| G["Cash + credit for the remainder"]
    E --> H["Atomic transaction: invoice + entry + stock"]
    F --> H
    G --> H
    H --> I["Thermal receipt POS-"]
    I --> J["Close shift: physical count"]
    J --> K["Z report + POS-DIFF variance posting"]
```

Everything between "payment" and "receipt" happens in **one transaction**: a failed entry cancels the
stock movement, and failed stock cancels the invoice. There is no intermediate state where goods are sold
without an entry, or an entry is posted without goods.

---

## Permissions and roles

| Permission | Unlocks |
|---|---|
| `pos.view` | The cashier screen, shifts, reports, and POS settings |
| `pos.create` | Executing a sale |
| `pos.edit` | Editing data tied to a shift |
| `pos.post` | Payment and posting |
| `pos.own` | Restricting visibility to the user's own shifts |
| `pos.delete` | Deleting module documents |
| `reports.view` / `reports.export` | The reports page and the export button |

| Role | Practical access |
|---|---|
| `super_admin` / `admin` | Everything, unrestricted |
| `manager` | The terminal, shifts, settings, and reports |
| `accountant` | Shifts and reports — to review drawer variances |
| `sales_rep` | The cashier screen, per their actual permissions |
| `viewer` | View only, no selling |

<Warning>
Access to the whole module is gated by `PermissionRoute module="pos"`. A user holding no `pos.*`
permission never sees the module in the sidebar at all — it is not shown and then rejected.
</Warning>

---

## Module page map

| Page | Route | What you find there |
|---|---|---|
| Cashier screen | `/pos` | Touch grid, barcode, cart, payment dialog, receipt |
| Shifts | `/pos/shifts` | Shift log, counts, Z report, historical variances |
| POS settings | `/pos/settings` | Default cash box, walk-in customer, allow and print toggles |
| POS reports | `/pos/reports` | Filters, grouping, and export by day, shift, or cashier |

<Note>
The cashier screen renders outside the app layout on purpose. A stray click never pulls the cashier out
of the sale and into the menus — intended behaviour, not a navigation bug.
</Note>

---

## Integration with the other modules

No double entry and no later synchronisation; everything happens at the moment of payment.

| Module | What is actually exchanged |
|---|---|
| **Sales** | A complete invoice with `is_pos = true` in invoice lists, sales reports, and aging for the credit portion |
| **Inventory** | Immediate deduction from the warehouse with the highest balance per product, with an outbound movement referencing the receipt number |
| **Accounting** | An instant entry: debit cash box and receivables / credit sales, output VAT, and cost of goods sold |
| **Settings** | Currency, tax rate, the `POS-` sequence, and the `pos.*` keys |
| **Reports Hub** | POS data feeds the central reports alongside regular sales invoices |

<Warning>
Posting reads **the GL account bound to the cash box**. A box with no bound account stops payment with an
explicit message before the invoice is created. Set the binding under cash and treasury settings before
the first shift.
</Warning>

---

## Module glossary

| Term | Exact meaning |
|---|---|
| **Shift** | The cashier's working period from opening the drawer to closing it; every sale belongs to one |
| **Cash box** | The cash drawer; each box has a GL account in the chart of accounts |
| **Default walk-in customer** | A `CASH` customer used for pure cash sales with no customer card |
| **Z report** | The shift closing document: sales, cash, expected, counted, and the variance |
| **`POS-DIFF`** | The reference of the drawer variance entry posted at closing, once per shift |

---

## What happens in accounting on every sale

The entry is built from the invoice lines and their cost, not from the cart total. That is why every sale
produces **two interlocking entries** inside the same transaction:

| Part | Debit | Credit |
|---|---|---|
| Revenue | Cash box (cash portion) + receivables (credit portion) | Sales + output VAT |
| Cost | Cost of goods sold | Inventory |

The first part measures profit; the second moves the goods' value from an asset into an expense. Skipping
the second inflates inventory and overstates profit — the most common accounting error in hand-built POS
systems. Here it happens automatically.

<Note>
If the cart carries a discount, posting needs `default_discount_allowed` bound. An invoice without a
discount never asks for the account at all, and an invoice with a discount fails with an explicit message
when the account is blank.
</Note>

---

## Shortcuts the cashier needs

| Key | Action | When |
|---|---|---|
| **F2** | Focus the search and barcode field | At the start of every customer |
| **F9** | Open the payment dialog | When the cart is complete |
| **F10** | Hold the current cart | When the queue builds up |

These three are enough to run the register with no mouse. Teach them to a new cashier before the first
shift — faster than explaining the menus, and less error-prone under pressure.

---

## Common errors and fixes

| Message as shown | Cause | Fix |
|---|---|---|
| "No open shift" | The cashier has not opened a shift yet | Click **Open shift**, pick the cash box, and enter the opening float |
| "You already have an open shift" | A second open attempt for the same user | Close the current shift from the shifts screen |
| "A registered customer is required for credit sales" | Credit or mixed payment with no customer | Select a customer before confirming payment |
| "The cash box is not linked to an accounting account" | The cash box has no GL account | Bind the box to an account in treasury settings |
| "The shift was closed during payment" | A concurrent close from another device | Open a new shift and take the payment again |

---

## Fixed rules

- **No selling without an open shift.** Only one shift per user, enforced by a unique index at the database level, not in the interface.
- **Credit requires a registered customer.** A pure cash sale accepts the default customer, but any credit portion is added to a real customer's balance.
- **Totals are computed on the server** from the lines inside the same transaction; any manual edit of the total from the interface is rejected on a mismatch.
- **The cart is saved locally** under the key `maghzaccount-pos`, so an in-progress sale survives a refresh or a restart.
- **Closing produces a Z report** and posts the drawer variance under the reference `POS-DIFF`, an idempotent entry that is not repeated on re-closing.

<Tip>
Read the shifts page before your first real run. Most POS problems are not about selling but about
reconciling the drawer at closing, and fixing them starts with understanding the equation
"expected = opening + cash".
</Tip>

---

<CardGroup cols={2}>
  <Card title="Cashier screen" icon="cash-register" href="/en/10-pos/01-terminal">
    The grid, the barcode, the cart, the atomic payment dialog, and the thermal receipt, step by step.
  </Card>
  <Card title="Shifts and the Z report" icon="clock-rotate-left" href="/en/10-pos/02-shifts">
    Opening a shift, the closing count, the variance equation, and the automatic `POS-DIFF` posting.
  </Card>
  <Card title="Settings and reports" icon="gear" href="/en/10-pos/03-settings-reports">
    The seven `pos.*` keys and sales analysis with filters, grouping, and export.
  </Card>
  <Card title="Sales invoice" icon="receipt" href="/en/08-sales/02-invoices">
    The same document in its full interface — the entry and the effects are identical.
  </Card>
</CardGroup>

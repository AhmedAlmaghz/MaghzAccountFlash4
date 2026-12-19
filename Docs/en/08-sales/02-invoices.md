---
title: "Sales Invoices — Creation and Atomic Posting"
sidebarTitle: "Sales Invoices"
description: "The central document of the sales module: lines with multiple units and currencies, header-only discount and VAT, a duplicate guard, and an atomic posting that books the entry, deducts stock, and raises receivables."
slug: "en/08-sales/02-invoices"
group: "Sales & Collections"
language: "en"
created: 2026-09-12
version: "0.82.3"
author: "Ahmed Almaghz"
---

# Sales Invoices — Creation and Atomic Posting

![Sales invoice list](../assets/sales/invoices.png)

<Info>
The invoice is the moment an agreement becomes an **accounting number**: a journal entry, a stock movement, and
a customer balance. All of it happens at **posting**, not at saving. Hence the module's most important rule: a
draft invoice changes nothing, and a posted invoice is not edited. Between those two states sits your decision.
</Info>

- **Access:** Sales ← Invoices (`/sales/invoices`)
- **Permissions:** `sales.view` to view (or `sales.own` for a rep — their own documents only), `sales.create` / `sales.edit` to create and edit, `sales.delete` to delete a draft, **`sales.post` to post**
- **Editor:** `/sales/invoices/new` to create and `/sales/invoices/:id` to edit

---

## The list

| Element | Description |
|---|---|
| **Total KPI** | Invoice count with the number posted and the number in draft |
| **Value KPI** | Total value of the displayed invoices |
| **Collected KPI** | What was actually collected through receipt vouchers |
| **Drafts KPI** | Invoices awaiting posting — watch this daily |

- **Search** by invoice number and customer, a **status filter** (draft/posted/partly paid/paid/cancelled),
  a **customer filter**, server-side **pagination**, and **Excel/PDF export**.
- Per-row buttons: detailed view, edit (draft only), print, delete (draft only), post.

---

![Detailed sales — every invoice line with item, quantity, price, and tax](../assets/reports/sales-detailed.png)

## The invoice editor — three parts

![Sales invoice editor](../assets/sales/invoice-editor.png)

### 1) Header

| Field | Description | Required |
|---|---|---|
| **Customer** | From the active customer list | Yes |
| **Date** | Prefilled with today | Yes |
| **Due date** | The receivables aging report is built on it | Optional |
| **Currency + exchange rate** | Defaults to Yemeni riyal `YER`; for another currency the **base-currency equivalent** appears immediately | Yes |
| **Payment type** | **Cash** (shows a **cash account** picker) or **credit** | Yes |
| **Invoice discount** | A fixed amount capped at the total — it cannot zero the invoice | Optional |
| **Reference** | The `reference` field — a paper invoice number or external reference | Optional |
| **Notes** | Appear on the printout and the statement | Optional |

### 2) Lines

| Field | Description |
|---|---|
| **Product** | Chosen from the list — shows **available stock** next to each product |
| **Unit** | A multi-unit picker: **switching the unit pulls in its selling price automatically** and shows the base-unit equivalent |
| **Quantity** | In the line's chosen unit |
| **Unit price** | Filled automatically with the last price this company charged this customer — editable |

#### Last-price auto-pricing

Selecting a product pulls the **last price this company charged this specific customer**, taken from
posted documents only, with correct conversion across units and currencies and a preference for rows in
the same unit. On a first-time customer the product card's default price is used instead.

- Changing the customer or the unit re-prices **manual lines only**.
- Any price you typed yourself, or one loaded from a saved document, is **never touched**.
- A hint under the line shows the price's source and date — so you know where the number came from
  before saving.
- Same behaviour in quotations and returns; in POS the cart price is corrected to the customer's last
  price without slowing down scanning.

### 3) Totals

Discount and VAT are computed at the **invoice header level only**:

```mermaid
flowchart LR
    A["Σ quantities × unit prices · = subtotal"] --> B["− invoice discount"]
    B --> C["= net taxable amount"]
    C --> D["+ VAT · 15% default"]
    D --> E["= invoice total"]
    E --> F["Cash: debit cash account"]
    E --> G["Credit: debit accounts receivable"]
```

<Warning>
Since `v0.36.8` and `v0.36.9`, **line-level discount and VAT were removed**. There is no discount or VAT field
on the line, and VAT is computed once on the invoice header's net amount. If you are migrating from an older
version, discounts that sat on lines must now be entered as a single invoice discount — otherwise the total changes.
</Warning>

---

## Duplicate guard

Before saving, a **fingerprint** is computed for the invoice and compared against existing documents:

| Case | Behavior |
|---|---|
| **Blocked match** (same customer, date, lines, and amounts) | **Full block** — a window shows the duplicate document and it is not saved |
| **Near match** (high similarity, not identical) | **Warning** with a similarity percentage — you can confirm and continue if it is intentional |

The guard is a safety cushion: a technical failure of the duplicate check does not block saving.

---

## Document lifecycle

```mermaid
stateDiagram-v2
    [*] --> Draft: Save
    Draft --> Posted: Post sales.post
    Posted --> Partially_Paid: Partial receipt voucher
    Partially_Paid --> Paid: Full settlement
    Posted --> Paid: Cash invoice
    Draft --> Cancelled: Cancel
    Posted --> [*]
    Paid --> [*]
    note right of Draft : Editing and deletion allowed — zero effect
    note right of Posted : Entry + stock + receivable — editing forbidden
```

| Status | Meaning | What you can do |
|---|---|---|
| **Draft** | Has affected nothing | Edit, delete, **post**, print |
| **Posted** | The entry issued, goods left, and the customer balance rose | Collect, print, read only |
| **Partly paid** | A partial collection through a receipt voucher | Continue collecting |
| **Paid** | Fully settled, or it was a cash invoice | Read and print |
| **Cancelled** | Cancelled per your policy | Excluded from balances and reports |

**Editing and deletion are for drafts only.** A posted invoice is corrected with a sales return.

---

## Posting effects — one transaction

<Steps>
  <Step title="Journal entry">
    Debit **accounts receivable** for the total — or **the chosen cash account** if it is a cash invoice;
    credit **sales** for the net amount, and credit **output tax** for the VAT.
  </Step>
  <Step title="Stock outflow movements">
    One line per invoice line, type `out` and referencing the invoice number, in **base** quantity (a carton at
    factor 12 issues 12 base units).
  </Step>
  <Step title="Warehouse selection">
    The deduction is taken from the warehouse with the **highest balance** for that product, otherwise the first
    warehouse created.
  </Step>
  <Step title="Customer balance">
    Increases by the outstanding amount (total − paid) — for credit invoices only.
  </Step>
  <Step title="Status flip">
    To **posted**, or to **paid** automatically if it is a cash invoice.
  </Step>
</Steps>

<Warning>
A **cash** invoice is marked paid the moment it is posted, and it has **no effect whatsoever on the customer
balance** — the sale itself is the collection. If you see a cash invoice showing as a debt in a statement, the
problem is the payment type saved on the invoice, not the posting.
</Warning>

---

## Full numeric example

A credit sale to Al-Noor: 2 cartons of juice (factor 12) with an invoice discount.

<Steps>
  <Step title="Open a new invoice">
    Sales ← Invoices ← **New invoice**.
  </Step>
  <Step title="Fill the header">
    Customer "Al-Noor Trading Est.". Date `2026-09-12`. Due date `2026-10-12`.
    Payment type **credit**. Currency `YER`.
  </Step>
  <Step title="Add the line">
    Product "Orange Juice" (stock shows 180). Unit **carton** → its price `9,000` is pulled in
    and the equivalent is shown: 1 carton = 12 pieces. Quantity `2`, unit price `9,000`.
  </Step>
  <Step title="Enter the discount">
    Subtotal `18,000`. Invoice discount `900` → net `17,100`.
  </Step>
  <Step title="Check the VAT">
    VAT at 15% on `17,100` = `2,565`. Total `19,665`.
  </Step>
  <Step title="Save as draft">
    `INV-00052` is created as a draft — no entry and no stock movement yet.
  </Step>
  <Step title="Post">
    Press **Post** and the full effect is executed in one transaction.
  </Step>
</Steps>

| Effect | Detail |
|---|---|
| Stock movement | Outflow of `2 × 12 = 24` base pieces, referencing `INV-00052` |
| Customer balance | 470,000 + 19,665 = **489,665** YER |

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Accounts receivable — Al-Noor | 19,665 | |
| Sales | | 17,100 |
| Output tax | | 2,565 |
| **Total** | **19,665** | **19,665** |

*Had it been cash through "Main Cash": debit cash 19,665, and the invoice is marked **paid** immediately with no
effect on the customer balance.*

---

## Printing and detailed view

- **Print:** a formal **A4** document with company branding (logo, name, address, tax number), customer data, the
  lines table with units, discount and VAT, a **status badge**, and an **overdue indicator** if the due date has passed.
- **Detailed view:** a window with the full header and lines, including units and their factors, base quantities,
  and uploaded attachments.

---

![Invoice details — the document-level statement of every invoice](../assets/reports/doc-invoices.png)

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| "Invoice not found or not in draft status" | Posting an already posted invoice | Check its status from the list |
| "Cannot delete posted invoice. Cancel it first." | Deleting a non-draft invoice | Correct with a sales return |
| "Cannot modify lines of posted invoice…" | Editing posted lines | Create a new invoice or a return |
| "Cannot delete invoice with payments…" | Deleting a draft that has a collection | Reverse the voucher first, then delete |
| "Paid amount cannot exceed total amount" | Paid is greater than the total | Adjust the paid amount |
| "Exchange rate must be positive" | A zero or negative exchange rate | Enter a positive rate |
| The "duplicate document" window | An exact match with an existing invoice | Review it — do not save twice |
| "sales.invoice.attachmentTooLarge" | An attachment larger than 2 MB | Compress the image or attach a smaller file |
| "Allowed discount account is not configured" | The invoice carries a discount and `default_discount_allowed` is blank | Bind the discount account in Default Accounts |
| "Tax period is closed" or "Fiscal year is locked" | The invoice date falls inside a closed period | Change the date or open the period |

---

## Tips

- **Always fill the due date** on credit sales — it is the basis of receivables aging and the overdue indicator on the printout.
- **Pick the right cash account for cash sales** — it is what the entry debits and what appears in the cash flow report.
- **Watch the "Drafts" card daily.** A forgotten draft means unrecorded revenue and stock that was never deducted.
- **Selling in a foreign currency?** Check the base-currency equivalent preview before saving — the exchange rate is stored with the invoice and never recalculated.
- **Use `reference` for the paper invoice number** — reading the invoice against the customer's papers needs it.
- **Do not number manually** — let `INV-` be generated from document sequences to guarantee ordering without gaps.

---

<CardGroup cols={2}>
  <Card title="Sales returns" icon="arrows-rotate" href="/en/08-sales/04-sales-returns">
    The correct route to correct a posted invoice.
  </Card>
  <Card title="Customers" icon="users" href="/en/08-sales/01-customers">
    How the customer receivable is built from invoices, vouchers, and returns.
  </Card>
  <Card title="Receipt vouchers" icon="cash-register" href="/en/06-accounting/03-vouchers">
    The collection that flips the invoice to partly paid or paid.
  </Card>
  <Card title="VAT" icon="percent" href="/en/04-settings/03-vat">
    The default rate and the ways to hide VAT on an invoice.
  </Card>
</CardGroup>

---
title: "Purchase Invoices and Purchase Orders — What Moves Stock and What Does Not"
sidebarTitle: "Purchase Invoices & Purchase Orders"
description: "A purchase order is an agreement with no accounting effect; the posted invoice is what brings stock in and creates the supplier payable — with header-level VAT and discount and a reference field for the paper invoice."
slug: "en/09-purchases/02-invoices-orders"
group: "Purchases & Suppliers"
language: "en"
created: 2026-09-12
version: "1.17.0"
author: "Ahmed Almaghz"
---

# Purchase Invoices and Purchase Orders — What Moves Stock and What Does Not

<Info>
These two documents differ in effect, not in shape. A **purchase order** is an agreement: no stock, no entry, no
balance. A **posted purchase invoice** is what brings goods into stock, creates the supplier payable, and issues
the entry — all in one transaction. Confusing the two is the most common reason balances look "missing" when in
fact they were never posted.
</Info>

- **Routes:** `/purchases/invoices` · `/purchases/orders`
- **Numbering:** invoices `PINV-` and orders `PO-` from document sequences
- **Posting:** `purchases.create` / `purchases.edit` to edit, and posting is a separate operation, not a draft

---

## Permissions

| Action | Permission |
|---|---|
| View lists and details | `purchases.view` |
| Create / edit a draft | `purchases.create` / `purchases.edit` |
| Delete a draft | `purchases.delete` |
| Post an invoice or a return | `purchases.post` |

---

## The relationship between the two documents

```mermaid
flowchart LR
    A["Purchase order PO- · agreement · no effect"] -->|"Convert to invoice"| B["Invoice PINV- draft"]
    B --> C{"Post"}
    C --> D["Journal entry"]
    C --> E["Stock in movements"]
    C --> F["Supplier balance increase · (credit only)"]
    B -->|"Delete"| G["No effect"]
```

The only path that moves anything is the arrow into "Post". Everything before it — including the entire order —
is ink on paper.

---

## Purchase invoice — the list

![Purchase invoice list](../assets/purchases/invoices.png)

- **KPI cards:** invoice count, total value, and **total accounts payable** (what you owe suppliers right now).
- **Search** by invoice number and supplier + status and supplier filters + server-side pagination + Excel/PDF export.

---

![Detailed purchases — purchase invoice lines, suppliers, and prices](../assets/reports/purchases-detailed.png)

## The invoice form

| Part | Fields |
|---|---|
| **Header** | Supplier, date, **due date**, payment type (**cash** — shows a cash account picker — or **credit**), currency and exchange rate with an equivalent preview, **`reference`**, notes |
| **Lines** | Product (shows stock and barcode), multi-unit picker (the unit pulls in its purchase price), quantity, unit price |
| **Header — discount and VAT** | An amount or percentage discount capped at the subtotal + VAT at the company rate |

<Note>
**The purchase price is filled automatically with the last price this company bought at from this
supplier** — from posted invoices only, with correct conversion across units and currencies and a
preference for rows in the same unit. On a first purchase the product card's `costPrice` is used.
Changing the supplier or the unit re-prices manual lines only, and any price you typed yourself is never
touched. A hint under the line shows the price's source and date. Same behaviour in purchase orders and
returns.
</Note>

**Saving** creates the invoice as a **draft** with a `PINV-` number — no effect yet.

<Note>
The **`reference`** field holds **the supplier's paper invoice number** (v0.36.4). Always fill it: it lets you match
the supplier statement to your invoices line by line and reveals a duplicate or missing invoice during review.
</Note>

<Warning>
**Discount and VAT are at the header level only** (v0.36.8/9). There is no per-line discount or VAT, because the
document matches the supplier invoice, which usually shows those values on the total. If your supplier's invoice
carries line discounts, add them up manually into one header discount before entry.
</Warning>

---

## Invoice lifecycle

```mermaid
stateDiagram-v2
    state "Draft" as draft
    state "Posted" as posted
    state "Partially paid" as partial
    state "Paid" as paid
    state "Cancelled" as cancelled
    [*] --> draft
    draft --> posted: Post — entry + stock + balance
    posted --> partial: Partial payment voucher
    partial --> paid: Full settlement
    posted --> paid: Full settlement
    draft --> cancelled
    posted --> cancelled
    cancelled --> [*]
```

| Status | Meaning | What you can do |
|---|---|---|
| **Draft** | Has affected nothing | Edit, delete, post |
| **Posted** | Stock came in, the supplier balance rose, and the entry issued | Settle with a payment voucher, read and print |
| **Partly paid** | Part settled | Continue settling |
| **Paid** | Fully settled | Read and print |
| **Cancelled** | Cancelled | Excluded from everything |

<Warning>
**A posted invoice is never deleted.** Deletion is for drafts only; a posted invoice has an entry, stock, and a
balance. To correct it, create a **purchase return** for the wrong amount or quantity. Do not try to delete or edit
it after posting.
</Warning>

---

## Posting effects (atomic)

One transaction that either succeeds entirely or rolls back:

1. **Journal entry:** debit **inventory** for the total after discount + debit **input tax** for the VAT / credit
   **accounts payable** for the total — or credit **the chosen cash account** if it is a cash invoice.
2. **Stock in movements** for each line (type `in` with the invoice number as reference) + a quantity increase **in
   the base unit**.
3. **The supplier balance increases by the outstanding amount** (total − paid) — for credit invoices only.

A cash invoice is **marked paid automatically** the moment it is posted and has no effect on the supplier balance at all.

<Note>
If the invoice carries a discount, the difference posts to `default_discount_received`. If it is not bound, the
operation is rejected with "Earned discount account is not configured" — the account is required only when a
discount exists.
</Note>

### Supplier settlement

Settlement is not managed from the invoice screen but through **payment vouchers** from Accounting: a posted
voucher links to the settled invoices, reduces the supplier balance, and flips their status to **partly paid** and
then **paid**.

---

## Purchase order

![Purchase order list](../assets/purchases/orders.png)

| Field | Description | Required |
|---|---|---|
| **Order number** | `PO-` automatic | Automatic |
| **Supplier + date** | The basis of the order | Yes |
| **Expected date** | When delivery is expected | Recommended |
| **Payment type** | Cash / credit — inherited by the invoice | No |
| **`reference`** | Your paper reference for the agreement | No |
| **Lines** | Products with expected quantities and prices | Yes |

### Order lifecycle

| Status | Meaning |
|---|---|
| **Draft** | Being prepared — editable, deletable, and convertible |
| **Sent** | Reached the supplier, awaiting delivery |
| **Partly received** | Part of the quantities arrived |
| **Received** | Everything arrived |
| **Invoiced** | Converted into a purchase invoice |
| **Cancelled** | Cancelled |

### The "Convert to purchase invoice" button

It appears on a **draft** and does the following: creates a **draft** purchase invoice from the order's lines,
linked to it through `purchaseOrderId`, and marks the order **invoiced**. Complete the invoice (VAT, discount), then
post it — that is when stock comes in and the supplier balance rises.

### Purchase order KPIs

Drafts, **pending** (sent + partly received, awaiting delivery), and invoiced. These three reveal the gap between
what you ordered and what actually arrived.

<Note>
An order **moves nothing** until it becomes an invoice and that invoice is posted. Converting an order into a draft
invoice also moves nothing — the effect begins at posting only.
</Note>

---

## Full numeric example

Buying 20 cartons of juice (factor 12) from Al-Khair:

<Steps>
  <Step title="Create the invoice">
    Purchases ← Invoices ← "New invoice". Supplier "Al-Khair", date `2026-09-12`, due `2026-10-12`, payment
    **credit**, currency YER.
  </Step>
  <Step title="Add the line">
    "Orange Juice" — unit **carton** (pulls in a purchase price of 6,000), quantity 20.
  </Step>
  <Step title="Set the discount and VAT">
    Subtotal 120,000. Header discount 2% = 2,400 → net 117,600. VAT 15% = 17,640. **Total 135,240**.
  </Step>
  <Step title="Save and review">
    Draft `PINV-00030` — no effect yet. Review the lines and fill `reference` with the supplier invoice number.
  </Step>
  <Step title="Post">
    The atomic effect: stock +240 base pieces (20 × 12), and the supplier balance 500,000 + 135,240 = **635,240**.
  </Step>
</Steps>

The resulting journal entry:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Inventory | 117,600 | |
| Input tax | 17,640 | |
| Accounts payable — Al-Khair | | 135,240 |
| **Total** | **135,240** | **135,240** |

Had it been cash through "Main Cash": credit cash 135,240, and it is marked **paid** automatically with no effect
on the supplier balance.

**Later:** a payment voucher of 100,000 linked to the invoice → status **partly paid** and balance 535,240.

**From an order:** if the purchase was ordered earlier with `PO-00015`, press "Convert to purchase invoice" on the
draft — `PINV-00030` is created from its lines and the order flips to **invoiced**.

---

## Fixed rules

| Rule | Detail |
|---|---|
| `PINV-` and `PO-` come from the system | Automatic numbering — do not type it |
| A draft enters nothing | No stock, no entry, and no balance before posting |
| Input tax versus output tax | A purchase books **input tax** (an asset that is deducted), unlike sales (output tax that is paid) |
| Stock in the base unit | A carton enters 12 pieces, and the factor is frozen with the line |
| An order moves nothing | Until it is converted to an invoice and posted |
| Settlement comes from Accounting | Payment vouchers are the only route to reducing the balance |
| Posted is never deleted | Correction is a purchase return, not a deletion |

---

## Common errors and fixes

| Message as shown | Cause | Fix |
|---|---|---|
| "Invoice not found or not in draft status" | Posting an already posted invoice | Check its status from the list — it needs no second posting |
| "Cannot delete posted invoice. Cancel it first." | Deleting a non-draft invoice | Correct with a purchase return |
| "Earned discount account is not configured" | The invoice carries a discount and `default_discount_received` is blank | Bind the account in Default Accounts |
| The balance did not rise after saving | The invoice is a draft | Post it |
| Stock increased in an unexpected warehouse | Posting uses the default warehouse first | Move it with a stock transfer |
| The purchase order does not accept conversion | Its status is not draft | Convert from the draft or create an invoice manually with the reference |

---

<Tip>
Work the **order → invoice** pairing for large purchases: the order documents the agreement, and the invoice
documents the actual receipt. Check the **total accounts payable** KPI before any new commitment — it is your real
liquidity indicator.
</Tip>

---

<CardGroup cols={2}>
  <Card title="Suppliers" icon="truck" href="/en/09-purchases/01-suppliers">
    The file whose balance rises when a credit invoice is posted.
  </Card>
  <Card title="Purchase returns" icon="arrows-rotate" href="/en/09-purchases/03-purchase-returns">
    The only route to correct a posted invoice — by reversal, not by deletion.
  </Card>
  <Card title="Default accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    Where you bind inventory, accounts payable, input tax, and earned discount.
  </Card>
  <Card title="VAT settings" icon="percent" href="/en/04-settings/03-vat">
    The rate the invoice engine reads when computing input tax.
  </Card>
</CardGroup>

---
title: "Suppliers — The File, Credit Balance, and Statement"
sidebarTitle: "Suppliers"
description: "The supplier register: contact data and tax number, an opening credit balance posted once, and a card with statement of account and accounts payable aging tabs."
slug: "en/09-purchases/01-suppliers"
group: "Purchases & Suppliers"
language: "en"
created: 2026-09-12
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Suppliers — The File, Credit Balance, and Statement

![Purchases hub with live counters](../assets/purchases/hub.png)

<Info>
The supplier is the party you buy from, and their balance is a **credit**: what you owe them. A supplier file is
not just an address book — it is where three things meet: the invoices posted to their account, the payment
vouchers that reduce their balance, and the opening balance posted **once** at creation and then locked. From
these three the statement of account and payables aging are built.
</Info>

- **Route:** `/purchases/suppliers`
- **Reading:** search, filtering, and server-side pagination
- **Card:** three tabs — details, statement of account, payables aging

---

## Permissions

| Action | Permission |
|---|---|
| View the list, card, and statements | `purchases.view` |
| Add / edit a supplier | `purchases.create` / `purchases.edit` |
| Delete a supplier | `purchases.delete` — blocked when invoices or returns exist |

---

## Supplier list

![Supplier list](../assets/purchases/suppliers.png)

The table shows: code, name, phone, **balance** (credit = what you owe them), active status, and action buttons.

- **Search** by name, phone, and code + an **active filter** + server-side pagination.
- **Export** the displayed list.
- **"New supplier"** is protected by `purchases.create`.

<Note>
The displayed balance is the net of posted payables only. A supplier with a draft invoice appears with a balance
lower than reality — because a draft enters neither the balance nor the statement. Post the invoice first.
</Note>

---

## Supplier file

| Field | Description | Required |
|---|---|---|
| **Code** | Auto-generated from document sequences | Automatic |
| **Name** | The supplier or organization name | Yes |
| **Phone / email** | Contact data | No |
| **Address** | Appears on purchase documents | No |
| **Tax number** | For input tax reports | No |
| **Active** | An inactive supplier disappears from new invoice pick lists | Yes |

### Opening credit balance

| Field | Description |
|---|---|
| **Opening balance** | The **credit** amount (what you owe the supplier) before you started using the system |
| **Opening date** | Orders the opening line in the statement and payables aging |

**How it is posted:** on save, **a single journal entry** is created:

| Account | Debit | Credit |
|---|---|---|
| Opening equity | The amount | |
| Accounts payable (suppliers) | | The amount |

The field is then **locked** — the opening balance is never posted twice, even if you edit the supplier's data
later. That is the correct behavior: an opening balance is an accounting event at a date, not a live value that changes.

<Warning>
The opening balance is **always a credit** — it is what you owe the supplier. If the supplier has a balance in
your favor (you paid in advance), do not enter it as a negative here; record it with an invoice or a voucher
later, because the opening entry is built on the assumption of a liability.
</Warning>

---

## Supplier card

```mermaid
flowchart LR
    A["Posted purchase invoice"] -->|"Credit"| B["Statement of account"]
    C["Posted payment voucher"] -->|"Debit"| B
    D["Posted purchase return"] -->|"Debit"| B
    E["Opening balance"] -->|"Credit once"| B
    B --> F["Running balance"]
    F --> G["Aging · 0-30 / 31-60 / 61-90 / 90+"]
```

### 1) Details

All file data with a balance summary — similar in structure to the customer card, but the movement effect is a **credit**.

### 2) Statement of account

A full account ledger of transactions with the supplier using a running balance:

| Line type | Debit | Credit |
|---|---|---|
| **Opening balance** | | The opening credit amount |
| **Posted purchase invoice** | | The invoice total — increases what you owe |
| **Posted payment voucher** | The payment amount — reduces what you owe | |
| **Posted purchase return** | The return total — reduces what you owe | |

**Balance equation:** `purchase invoices − payment vouchers − posted purchase returns + the opening balance`.

A positive balance = **accounts payable** (you owe the supplier). The statement is **printable** with company
letterhead to send to the supplier.

### 3) Accounts payable aging

Splits what is outstanding into buckets of **0-30 / 31-60 / 61-90 / 90+ days** by due date — the basis for
payment planning and payment priorities.

<Note>
Payables aging needs `due_date` on invoices. An invoice with no due date is treated as its own date, so it always
appears in the first bucket and distorts the aging picture. Fill the due date when creating the invoice.
</Note>

---

## Supplier settlement

Settlement does not happen from the supplier screen, but through **payment vouchers** in the Accounting module:
create a payment voucher linked to the posted invoices being settled. The voucher posts an entry of **debit
accounts payable / credit cash or bank**, which reduces the supplier balance and flips the settled invoices to
**partly paid** and then **paid**.

The reason for this separation: settlement is a cash movement with its own document and entry, and linking it to
the supplier screen would have created a second route for the same movement — and differences come from having two routes.

---

![Supplier statement — balances with payables aging](../assets/reports/supplier-statement.png)

## Numeric example

<Steps>
  <Step title="Create the supplier">
    Purchases ← Suppliers ← "New supplier". Name: "Al-Khair Distribution Stores", phone `712345678`.
  </Step>
  <Step title="Enter the opening balance">
    `500,000` YER, opening date `2026-09-01`.
  </Step>
  <Step title="Save">
    The opening entry is posted once: debit opening equity 500,000 / credit accounts payable 500,000.
  </Step>
  <Step title="Check the statement">
    First line: "Opening balance — credit 500,000 — running balance 500,000".
  </Step>
  <Step title="Receive an invoice">
    Invoice `PINV-00030` for 900,000 posted: a credit line → balance **1,400,000**.
  </Step>
  <Step title="Pay an amount">
    600,000 through a payment voucher linked to the invoice: a debit line → balance **800,000**, and the invoice
    status is **partly paid**.
  </Step>
</Steps>

After the sixth step, 300,000 appears in the appropriate aging bucket according to the due date — the remaining
balance, not the total.

---

## Fixed rules

| Rule | Detail |
|---|---|
| The opening balance is a credit and happens once | Posted at creation only, then the field is locked |
| The statement shows posted documents only | Drafts enter neither the statement nor the balance |
| Settlement goes through payment vouchers | There is no "pay" field on the supplier screen |
| A cancelled invoice is excluded | It enters neither the balance nor the statement |
| Deletion is protected | A supplier with invoices is not deleted — deactivate it instead |

---

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| "Cannot delete supplier with existing…" | The supplier has invoices or returns | Deactivate the supplier instead of deleting |
| The opening balance field is locked | The opening balance was posted at creation | Correct with journal entries from Accounting |
| The balance does not reflect a new invoice | The invoice is still a draft | Post the invoice so it enters the statement |
| The invoice did not flip to "paid" | The payment voucher was not posted or not linked to invoices | Post the voucher and link it |
| The supplier does not appear in the invoice list | It is inactive | Activate it from its card |

<AccordionGroup>
  <Accordion title="Why can I not correct a wrong opening balance?" icon="lock">
    Because the entry was posted and affected the trial balance. The correct correction is a manual adjustment
    entry from Accounting that reverses the difference, not rewriting history. This preserves the audit trail.
  </Accordion>
  <Accordion title="Do supplier balances appear on the balance sheet?" icon="calculator">
    Yes — total accounts payable appears as a liability on the balance sheet, and each supplier contributes through
    its posted entry. Check the period's balance sheet report to reconcile.
  </Accordion>
</AccordionGroup>

---

## How each document affects the balance

The balance is not a stored number edited by hand — it is the sum of documents. This table shows what increases
it, what decreases it, and what does not touch it:

| Document | Its status | Effect on the supplier balance |
|---|---|---|
| Opening balance | Posted at creation | **+** once, then locked |
| Purchase invoice | Draft | Nothing |
| Purchase invoice | **Posted** | **+** the total |
| Purchase invoice | Cash and posted | Nothing — settled at the moment of posting |
| Purchase invoice | Cancelled | Nothing |
| Payment voucher | Draft | Nothing |
| Payment voucher | **Posted and linked** | **−** the paid amount |
| Purchase return | Draft | Nothing |
| Purchase return | **Posted** | **−** the total |

The general rule: **only posted documents affect anything, and a draft touches nothing.** That is why the balance
sometimes looks "behind" your work — because you created the document and have not posted it yet.

<Info>
There is no "edit balance" field on the supplier screen, and that is deliberate. Every balance change must be
matched by a document and an entry. A balance typed by hand is a balance that cannot be audited.
</Info>

---

## When to deactivate a supplier instead of deleting

Deletion is available only for a supplier **with no documents at all**. Deleting a supplier with a history erases
an existing liability from the books — which is why the system blocks it.

| Case | Correct action |
|---|---|
| A new supplier created by mistake and never used | Delete it |
| A supplier you stopped dealing with | **Deactivate** it — it disappears from invoice lists and keeps its history |
| A supplier merged into another | Deactivate the old one and document the reason in its notes |
| A supplier with an open balance you stopped trading with | Settle the balance then deactivate it — do not leave a liability hanging |

---

## Tips

- Review the **aging** tab before any payment and pay the oldest first — it protects both supplier trust and your liquidity.
- Print the statement and send it with every large payment: it prevents most disputes before they start.
- Fill the **tax number** for every supplier — input tax reports need it for reconciliation.
- Use the active filter to hide discontinued suppliers without losing their accounting history.
- Do not create a new supplier for each one-off invoice from the same party — consolidation is what makes the statement and aging useful.

---

<CardGroup cols={2}>
  <Card title="Purchase invoices and orders" icon="file-invoice" href="/en/09-purchases/02-invoices-orders">
    What actually increases the supplier balance — the posted invoice, not the order.
  </Card>
  <Card title="Purchase returns" icon="arrows-rotate" href="/en/09-purchases/03-purchase-returns">
    How the supplier balance decreases when goods go back, and why it is the only route for correction.
  </Card>
  <Card title="Payment vouchers" icon="coins" href="/en/06-accounting/03-vouchers">
    The document that settles a supplier and flips invoices to paid.
  </Card>
</CardGroup>

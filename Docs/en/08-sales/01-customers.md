---
title: "Customers — The File, Opening Balance, and Statement"
sidebarTitle: "Customers"
description: "The full customer register: contact data and credit limits, an opening debit balance posted once, and a customer card with three tabs — details, statement of account, and receivables aging."
slug: "en/08-sales/01-customers"
group: "Sales & Collections"
language: "en"
created: 2026-09-12
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Customers — The File, Opening Balance, and Statement

![Customer list](../assets/sales/customers.png)

<Info>
Accounts receivable are **a debit balance by nature**: a number representing what the customer owes you, not
what you own. Every line in a customer's statement must be explainable from at least one document — an invoice,
a receipt voucher, or a return. This page explains how that number is built, from which documents, and how an
old balance is opened once without becoming a back door for editing balances.
</Info>

- **Access:** Sales ← Customers (`/sales/customers`)
- **Permissions:** `sales.view` to view, `sales.create` / `sales.edit` to add and edit, `sales.delete` to delete
- **Global search:** `Ctrl+K` reaches the customer by name, phone, or code

---

## Customer list

| Column | Description |
|---|---|
| Code | `CUS-` prefix from document sequences |
| Name | The customer or organization name |
| Phone | The primary contact number |
| **Balance** | Debit is colored amber, credit green |
| Status | Active / inactive |

- **Search** by name, phone, and code, an **active filter**, and server-side **pagination**.
- **KPIs:** total customers, active ones, total balances (debit and credit separately).
- **Add new customer** is protected by `sales.create`.

---

## New customer screen

### Fields

| Field | Description | Required |
|---|---|---|
| **Code** | Auto-generated with the `CUS-` prefix; can be typed manually | Automatic |
| **Name** | The customer or organization name | Yes |
| **Phone** | The primary contact number | Optional |
| **Email** | For e-invoicing and correspondence | Optional |
| **Address** | Appears in the printed invoice header | Optional |
| **Tax number** | Appears on the official invoice and in tax reports | Optional |
| **Credit limit** | The ceiling allowed for receivables on this customer | Optional |
| **Active** | An inactive customer disappears from new invoice pick lists | Yes |

<Note>
The credit limit is **advisory** — it is shown on the card and does not block saving when exceeded. If you want
a hard block, the sales policy needs a human review step for large credit sales, not an automatic lock that
stops work.
</Note>

### Opening debit balance

| Field | Description |
|---|---|
| **Opening balance** | The debit amount (what the customer owes you) before you started using the system |
| **Opening date** | Orders the opening line in the statement and receivables aging |

On save, **a single journal entry** is created:

| Account | Debit | Credit |
|---|---|---|
| Accounts receivable `11201` | The amount | |
| Opening equity | | The amount |

The field is then **locked** — the opening balance is never posted twice, even if you edit the customer's data.

<Warning>
The opening balance is not an adjustment tool. If you got the amount wrong, do not edit it — it is posted in an
entry. Correct it with an accounting entry in the Accounting module (a receipt voucher or an adjustment entry),
otherwise the statement balance stops matching the general ledger.
</Warning>

---

## Customer card — three tabs

### 1) Details

All card data plus a balance summary and the credit limit — the same form as the add screen in read/edit mode.

### 2) Statement of account

A full account ledger with lines ordered by date and a **running balance**:

| Line type | Debit | Credit |
|---|---|---|
| **Opening balance** | The opening debit amount | (if it is a credit) |
| **Invoice** (not cancelled, not cash) | The invoice total | |
| **Return** (posted) | | The return total |
| **Receipt voucher** (posted) | | The collected amount |

- The running balance is computed line by line: debits increase it, credits decrease it.
- **Printable** — an official statement with company letterhead to send to the customer.

### 3) Receivables aging

Splits the outstanding amount into buckets of **0-30 / 31-60 / 61-90 / 90+** by due date, with the invoice
count in each bucket and the total outstanding. It relies on posted unpaid invoices + the opening balance −
payments − returns.

---

## The balance equation

The balance in the list and on the card is computed **from the documents directly**, not from a stored column:

```mermaid
flowchart LR
    A["Opening balance"] --> E["Customer balance"]
    B["Posted sales invoices · not cancelled and not cash"] --> E
    C["Posted receipt vouchers"] -->|Minus| E
    D["Posted sales returns"] -->|Minus| E
    E --> F{"Sign"}
    F -->|Positive| G["Receivable · amber"]
    F -->|Negative| H["Credit · green"]
```

![Customer statement — balances with receivables aging 0-30 / 31-60 / 61-90 / 90+](../assets/reports/customer-statement.png)

| Component | Effect |
|---|---|
| Opening balance | Plus |
| Σ posted sales invoices (not cancelled, not cash) | Plus |
| Σ posted receipt vouchers | Minus |
| Σ cash POS payments against credit invoices | Minus |
| Σ posted sales returns | Minus |

<Note>
The same rule is applied to every customer in the list at once, computed inside the query rather than in the UI.
That is why no customer's balance lags behind its documents, and why you never need a "recalculate balances"
step after posting.
</Note>

<Note>
A **cash** invoice does not enter the equation: the sale itself is the collection, so no receivable arises.
That is why you do not see a cash invoice in the customer statement — correct behavior, not missing data.
</Note>

---

## Full numeric example

<Steps>
  <Step title="Open a new customer">
    Sales ← Customers ← **New customer**. The code appears as `CUS-00014`.
  </Step>
  <Step title="Enter the data">
    Name "Al-Noor Trading Est.", phone `777123456`, tax number `3001234567`,
    credit limit `2,000,000` YER.
  </Step>
  <Step title="Enter the opening balance">
    `350,000` YER dated `2026-09-01`.
  </Step>
  <Step title="Save and review the entry">
    The opening entry is posted once and the field is locked.
  </Step>
  <Step title="Sell a credit invoice">
    Invoice `INV-00052` for `120,000` YER. After posting, the balance becomes `470,000`.
  </Step>
  <Step title="Collect">
    A receipt voucher for `200,000` YER. The balance drops to `270,000` and reflects in receivables aging.
  </Step>
</Steps>

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Accounts receivable — Al-Noor | 350,000 | |
| Opening equity | | 350,000 |

| Event | Effect on balance | Balance |
|---|---:|---:|
| Opening balance | +350,000 | 350,000 |
| Posted invoice `INV-00052` | +120,000 | 470,000 |
| Receipt voucher `200,000` | −200,000 | **270,000** |

### Reading receivables aging on this example

If the report date were `2026-10-15`, and the invoice's remaining `120,000` fell due on `2026-10-12`, the
distribution would be:

| Bucket | Amount | Why |
|---|---:|---|
| 0-30 days | 0 | The delay has not set in yet |
| 31-60 days | 0 | — |
| 61-90 days | 0 | — |
| 90+ days | 120,000 | An opening balance with no date is treated as the oldest debt |

The figure in each bucket is the **remaining** amount, not the invoice total: any partial collection reduces the
bucket in which the remainder falls due. That is why one invoice can appear split across two buckets if part of
it was settled late.

<Warning>
Receivables aging relies on the **due date**, not the invoice date. An invoice dated long ago with a distant due
date appears in a recent bucket — and that is correct accounting: the debt is not yet due. Do not base a
collection decision on the issue date alone.
</Warning>

---

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| "Cannot delete customer with existing invoices…" | The customer has invoices, quotations, or returns | Deactivate the customer instead of deleting |
| The opening balance field is locked | The opening balance was posted at creation | Correct with entries or a receipt voucher from the Accounting module |
| The balance does not include a new invoice | The invoice is still a draft | Post the invoice so it enters the balance and the statement |
| The opening line sits in the 90+ bucket | An opening balance with no date, so it is treated as the oldest debt | Expected — a dated opening balance would have appeared in its own bucket |
| The customer does not appear in the invoice list | The customer is inactive | Activate it from its card |
| A negative balance although invoices are open | A collection or return exceeds the invoices | Review the statement line by line — a negative balance is an advance collection or a return with no invoice |

---

## Tips

- **Fill the tax number from day one** — the official invoice and tax reports need it, and editing it later does
  not reissue old invoices.
- **Review the receivables aging tab weekly.** Anything beyond 90 days needs a collection plan, not patience.
- **Print the statement with every large collection** — it prevents most disputes before they start.
- **Use the credit limit as a human policy.** Review it before a large credit sale, not after it becomes overdue debt.
- **Do not create a customer per cash invoice** — use a default cash customer or POS.

---

<CardGroup cols={2}>
  <Card title="Sales invoices" icon="receipt" href="/en/08-sales/02-invoices">
    The document that increases the customer balance when posted.
  </Card>
  <Card title="Sales returns" icon="arrows-rotate" href="/en/08-sales/04-sales-returns">
    How a return reduces the customer balance and puts the goods back in stock.
  </Card>
  <Card title="Receipt vouchers" icon="cash-register" href="/en/06-accounting/03-vouchers">
    The collection that lowers receivables and flips the invoice status.
  </Card>
  <Card title="Quotations" icon="tag" href="/en/08-sales/03-quotations">
    The step before the invoice for a new customer.
  </Card>
</CardGroup>

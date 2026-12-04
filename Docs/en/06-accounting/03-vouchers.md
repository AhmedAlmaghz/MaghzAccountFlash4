---
title: "Receipt and Payment Vouchers — Daily Cash Movement"
sidebarTitle: "Receipt and Payment Vouchers"
description: "A receipt voucher for what enters the cash box and a payment voucher for what leaves: fields, invoice linking, lifecycle, and the entry generated on posting."
slug: "en/06-accounting/03-vouchers"
group: "Accounting & Finance"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Receipt and Payment Vouchers — Daily Cash Movement

![Receipt vouchers screen — status, party, and amount](../assets/accounting/receipt-vouchers.png)

<Info>
A voucher is the fastest way to record cash in or out — faster than a journal entry because the system knows both sides for
you: cash on one side, and the customer, supplier, or expense account on the other. But it is not an accounting shortcut:
on posting it generates a **full entry** with the very lines you would have written by hand, and updates the party balance
and the linked invoice in the same transaction.
</Info>

- **Receipt voucher:** Sidebar → Accounting → Receipt Vouchers — `/accounting/receipt-vouchers`
- **Payment voucher:** Sidebar → Accounting → Payment Vouchers — `/accounting/payment-vouchers`
- **Numbering:** `RV-000001` for receipts, `PV-000001` for payments — from the sequences
- **Permissions:** `accounting.view` to view, `accounting.create` to create, `accounting.post` to post, `accounting.edit` / `accounting.delete` on drafts

## The two vouchers share a structure and mirror each other in direction

| | **Receipt voucher** | **Payment voucher** |
|---|---|---|
| Direction | Money **coming in** to cash or bank | Money **going out** of it |
| Party | Customer — **required** | **Supplier or expense account — at least one** |
| Effect on the receivable | Lowers the customer's debit balance | Lowers the supplier's credit balance, or charges an expense |
| Entry on posting | Debit cash / credit customer | Debit supplier or expense / credit cash |
| Linking | An unpaid sales invoice | An unpaid purchase invoice |

```mermaid
flowchart LR
    subgraph REC["Receipt voucher"]
        R1["Debit: cash or bank"] --> R2["Credit: customer"]
    end
    subgraph PAY["Payment voucher"]
        P1["Debit: supplier or expense account"] --> P2["Credit: cash or bank"]
    end
    R2 -.->|"lowers receivables"| L["Party balances"]
    P1 -.->|"lowers payables or raises expense"| L
    R1 --> C["Same cash box · same journal entry"]
    P2 --> C
```

The diagram shows what must stay clear: both vouchers write to the **same** cash account and the same entries table, and
the only difference is the direction of the other side. That is why the daily cash cycle is closed with both vouchers
together, not one alone.

---

## The voucher lifecycle

| Status | Meaning | What you can do |
|---|---|---|
| **Draft** (`draft`) | No effect on the balance or the invoice | Edit, delete, post, print |
| **Posted** (`posted`) | The entry was issued, the balance updated, the invoice moved | Read, print, **reverse** only |
| **Reversed** (`reversed`) | Reversed with a mirror entry | Read only — final |
| **Cancelled** (`cancelled`) | A draft discarded before posting | Read only |

### What happens the moment you press "Post"?

Everything below happens in **one transaction**: it either all succeeds or all rolls back.

```mermaid
sequenceDiagram
    participant U as Accountant
    participant V as Voucher
    participant G as Posting gates
    participant JE as Entries
    participant AR as Party balance
    participant INV as Invoice
    U->>V: "Post"
    V->>V: Status = draft?
    V->>G: Check tax period and fiscal year
    G-->>V: Open
    V->>G: Check cash sufficiency (payments)
    G-->>V: Sufficient
    V->>JE: Create a balanced entry
    V->>AR: Lower or raise the party balance
    V->>INV: Update paid_amount and the invoice status
    V->>V: Status = posted
    Note over V,INV: Any failing step = the whole thing rolls back
```

<Warning>
**A posted voucher cannot be edited — not even the invoice link or the applied amount.** Editing any financial item on a
posted voucher corrupts three things at once: the entry in the books, the party balance, and `paid_amount` on the invoice.
So the system rejects it explicitly, and the correct path is a reversing voucher followed by a correct one.
</Warning>

---

## Fields — receipt voucher

| Field | Description | Required |
|---|---|---|
| Voucher number | **Automatic from the sequence** (`RV-…`) — generated on save | Automatic |
| Date | The collection date — determines the period the entry falls in | Yes |
| Customer | From the customer list | Yes |
| Amount | The voucher value — **greater than zero** | Yes |
| Currency and exchange rate | The base-currency equivalent is stored on the server | No (base by default) |
| Payment method | Cash / bank / cheque — **cash by default** | Yes |
| Cheque number and date | Appear when the cheque method is selected, and print on the voucher | When paying by cheque |
| Cash box | The receiving cash box or bank — must be linked to a book account | Yes in practice |
| Reference | The paper document number if any (v0.36.4) — not used in automatic numbering | No |
| Linked invoice | An **unpaid** sales invoice for this customer | No |
| Applied amount | The portion of the voucher applied to the invoice | No |
| Notes | Free text shown on print | No |

<Warning>
Choose a **cash box linked to a book account**. A cash box with no account halts posting because the system does not know
which debit account to charge the amount to — and the voucher stays a draft until you fix the link. Link cash boxes from
[Default Accounts](/en/04-settings/06-default-accounts).
</Warning>

## Fields — payment voucher

![Payment vouchers screen](../assets/accounting/payment-vouchers.png)

The same structure, with material differences on the party side:

| Field | Difference from a receipt voucher |
|---|---|
| Supplier | Optional **on condition** that an expense account is present instead |
| Expense account | Optional **on condition** that a supplier is present instead |
| Purchase invoice | Appears only after a supplier is selected, and lists their unpaid invoices |
| Payment method | Same options, and the same requirement for a cheque number |

<Warning>
Leaving both the supplier and the expense account **empty** is rejected with "A supplier or expense account is required".
Selecting both is not an error — the supplier takes the paid portion of its invoice and the expense account takes the
rest — but usually you need only one.
</Warning>

---

## Invoice linking — where the amount goes

When you select an unpaid invoice, the system suggests an **applied amount** equal to the smaller of the voucher amount and
the invoice's remaining balance. Rules:

| Case | Behaviour |
|---|---|
| Applied amount greater than the voucher amount | Rejected: "The applied amount cannot exceed the voucher amount" |
| An invoice selected with no applied amount | The full voucher amount is applied |
| A voucher with no invoice | Lowers the party's overall balance only, touching no invoice |
| A fully paid invoice | Does not appear in the list — the list shows unpaid invoices only |
| A cancelled invoice | Linking to it is rejected |

The material difference: a **linked voucher** makes ageing and statements accurate, because the system knows which invoice
was paid. An **unlinked voucher** lowers the overall balance and leaves the invoice showing as overdue — correct
accounting, but it breaks the ageing report.

---

## Numeric example — a partial collection

Customer "Al-Noor Establishment" has a balance of **17,250 YER** against an unpaid invoice (15,000 sale + 2,250 tax). We
received **10,000** from them in cash:

<Steps>
  <Step title="Open the editor">
    Accounting → Receipt Vouchers → "New voucher". The voucher number appears from the sequence.
  </Step>
  <Step title="Select the customer">
    "Al-Noor Establishment" — their list of unpaid invoices appears.
  </Step>
  <Step title="Link the invoice">
    Select the invoice. The system suggests an applied amount of 10,000 (it does not exceed the voucher amount).
  </Step>
  <Step title="Enter the amount and method">
    Amount `10000`, method "Cash". Set the cash box if you have more than one.
  </Step>
  <Step title="Save a draft, then review">
    The draft has no effect — review the party and the amount, then press "Post".
  </Step>
  <Step title="Verify the effect">
    The customer balance becomes 7,250, the invoice carries a 10,000 payment, and the entry appears in the cash ledger.
  </Step>
</Steps>

| Item | Before | After |
|---|---:|---:|
| Customer balance (trade receivables `11201`) | 17,250 | **7,250** |
| Cash balance (`11101`) | — | **+10,000** |

And the posted entry:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Main cash box `11101` | 10,000 | |
| Trade receivables `11201` | | 10,000 |
| **Total** | **10,000** | **10,000** |

### Payment voucher example for a supplier

You paid supplier "Gulf Supplies" **25,000** from the cash box as a partial settlement of an invoice:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Trade payables `21101` | 25,000 | |
| Main cash box `11101` | | 25,000 |

### Payment voucher example on an expense account — no supplier

You paid **8,000** in cash for office electricity. There is no supplier and no invoice, so you pick the expense account:

| Field | Value |
|---|---|
| Supplier | Empty |
| Expense account | "Miscellaneous expenses" `52301` |
| Amount | `8000` |
| Payment method | Cash |

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Miscellaneous expenses `52301` | 8,000 | |
| Main cash box `11101` | | 8,000 |

<Note>
Note the difference in effect: a payment settling a supplier **does not pass through the income statement** — it is a
settlement of a liability, not a new expense. A payment on an expense account appears immediately in the income statement
under expenses. Confusing the two is the most common cause of inflated expenses in the monthly report.
</Note>

---

## The list and export

Both screens show a vouchers table: voucher number, date, party, amount with a "Linked" badge for those with an invoice,
and status. The `DynamicTable` tools work on it: hide columns, sort, per-column filter, and saved preferences.

- **Status filter:** All / Draft / Posted — review drafts before closing the day.
- **Export:** Excel and PDF from the toolbar, exporting what the screen shows with its filters.
- **Print:** an official receipt with the logo, company name, party name, amount, and payment method.

![Detailed vouchers — receipt and payment vouchers with their full details](../assets/reports/vouchers-detailed.png)

## Common errors

| Message | Cause | Fix |
|---|---|---|
| "The applied amount cannot exceed the voucher amount" | You entered an applied amount greater than the voucher value | Lower the applied amount or link a larger voucher |
| "A supplier or expense account is required" | The party was left empty on a payment voucher | Select a supplier or an expense account |
| "Cash balance does not cover this" | The book balance is less than the amount paid | Fund the cash box with a receipt voucher first, or change the cash box |
| Editing a posted voucher is rejected | Protection of posted documents | Create a reversing voucher, then a correct one |
| The voucher number cannot be typed | Automatic generation from the sequence | This is correct — save and the number is generated |
| "The tax period is closed" | The voucher date falls inside a `closed`/`filed` period | Change the date to an open period |
| The voucher stays a draft with no message | The cash box is not linked to a book account | Link the cash box to an account, then post again |

<AccordionGroup>
  <Accordion title="A receipt voucher with no invoice — is that an error?" icon="triangle-exclamation">
    Not an error, but it costs you ageing accuracy. Use it when you receive a payment on account or an advance before the
    invoice is issued. If the invoice already exists, link it — it saves you a manual reconciliation later.
  </Accordion>

  <Accordion title="Why can't I edit a posted voucher, even just the notes?" icon="lock">
    Notes alone are allowed on some paths, but **any financial item** — amount, currency, party, cash box, date, invoice
    link — is blocked. The difference is that the first changes no balance, while the second changes three balances at once.
  </Accordion>

  <Accordion title="A voucher is linked to an invoice, then the invoice is cancelled — what happens?" icon="arrows-rotate">
    The system rejects posting with "A voucher cannot be linked to a cancelled invoice". The correct path: cancel the draft
    voucher, or post a new voucher with no link, then settle the receivable with an adjustment entry.
  </Accordion>

  <Accordion title="Can I pay more than the invoice's remaining balance?" icon="calculator">
    Yes — the excess is applied to the overall receivable, not the invoice, and the invoice becomes fully paid while the
    remainder is a credit balance for the customer. But the amount applied to the invoice itself never exceeds the voucher
    amount under any circumstance.
  </Accordion>

  <Accordion title="A receipt voucher against a customer with no balance — is it accepted?" icon="coins">
    Yes, creating a credit balance for the customer (an advance payment). But linking it to a nonexistent invoice is
    rejected, because linking needs a real unpaid invoice. See the customer statement in the
    [reports hub](/en/14-reports/02-reports-hub).
  </Accordion>
</AccordionGroup>

## Tips

- **Post and link vouchers on the same day** — a linked voucher is what makes the ageing report dependable.
- **Do not leave drafts piling up:** actual cash will differ from the book balance by every draft's amount.
- **Record the cheque number in its field** — it appears on the receipt and eases bank reconciliation.
- **Check the difference:** after a large voucher, the change in the party balance must equal the voucher amount exactly (17,250 − 10,000 = 7,250).
- **Separate cash from bank with two cash boxes** — combining them in one makes bank reconciliation impossible.

<CardGroup cols={2}>
  <Card title="Journal Entries" icon="file-invoice" href="/en/06-accounting/02-journal-entries">
    What the voucher generates automatically — the same structure, but written by you.
  </Card>
  <Card title="Financial Reports" icon="chart-line" href="/en/06-accounting/04-financial-reports">
    Where the voucher's effect appears in the ledger and the cash flow statement.
  </Card>
  <Card title="Financial Controls" icon="shield" href="/en/06-accounting/05-financial-controls">
    The "cash balance does not cover this" gate and how overrides are audited in the audit log.
  </Card>
  <Card title="Sales Invoices" icon="receipt" href="/en/08-sales/02-invoices">
    The invoice a receipt voucher links to and deducts the applied amount from.
  </Card>
</CardGroup>

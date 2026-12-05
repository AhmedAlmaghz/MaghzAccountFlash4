---
title: "Shifts — Opening the Drawer, Closing It, and the Z Report"
sidebarTitle: "Shifts"
description: "Managing cash box shifts: opening with a declared float, closing with a physical count, storing the variance, and posting a drawer short or over as an automatic entry with the POS-DIFF reference."
slug: "en/10-pos/02-shifts"
group: "Point of Sale (POS)"
language: "en"
created: 2026-09-12
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Shifts — Opening the Drawer, Closing It, and the Z Report

![The shifts screen with drawer balances](../assets/pos/shifts.png)

<Info>
A shift is the bridge between the cash drawer and the ledger. At opening you declare an amount; at closing
you count what is actually in the drawer. The gap between counted and expected is not a passing number —
it is stored on the shift record and posted automatically as an entry with the reference `POS-DIFF`. This
page explains the whole equation and where every figure in it comes from.
</Info>

- **Route:** `/pos/shifts`
- **Permissions:** `pos.view` to view; shift management is covered by the `pos.*` permissions
- **Reading:** server-side paging — stays fast with thousands of records

---

## The shifts screen

A table listing every shift (newest first) across all cashiers and cash boxes:

| Column | What it represents |
|---|---|
| Shift number / cashier | The user who opened the shift |
| Cash box | The linked box, which has a GL account in the chart of accounts |
| Open / close time | The start and end of the shift |
| Opening float | The cash declared in the drawer at opening |
| Closing amount | The amount **actually counted** at closing |
| Expected | Opening float + the sum of cash payments |
| **Variance** | Counted − expected, colour-coded: green "Balanced", blue "Over", red "Short" |
| Status | Open / Closed |

### The one-shift rule

**Only one open shift per user** — the rule is enforced by a unique partial index at the database level,
not in the interface alone. That is why two devices opened at the same instant cannot bypass it. A second
open attempt is rejected with "You have an open shift — close it before opening a new one".

---

## Where you manage a shift

| Place | When you use it |
|---|---|
| The cashier screen `/pos` | Opening in the morning and closing in the evening — the buttons sit in the top bar |
| The shifts screen `/pos/shifts` | Daily and weekly review, printing the Z report of a past shift, tracking historical variances |

From the shifts screen you can open the details of any closed shift: the payment rows for each invoice and
the list of its `POS-` numbered receipts with each receipt's total — the full reference when reconciling
the drawer against the invoices.

---

## Workflow

```mermaid
stateDiagram-v2
    [*] --> Open: open with a declared float
    Open --> Open: sell · hold · reprint
    Open --> Closed: physical count + confirm close
    Closed --> [*]: Z report + POS-DIFF entry
```

### Opening a shift

<Steps>
  <Step title="Open the cashier screen">
    The opening prompt appears if you have no open shift.
  </Step>
  <Step title="Pick the cash box">
    Pre-filled from `pos.defaultCashBoxId` if you set the default.
  </Step>
  <Step title="Enter the opening float">
    The actual cash in the drawer at the start — for example 50,000 YER as an operating float.
  </Step>
  <Step title="Click Open shift">
    The opening time is stamped and the shift badge appears in the top bar.
  </Step>
</Steps>

### Closing a shift

<Steps>
  <Step title="Open the closing dialog">
    From the top bar on the cashier screen, or from the shifts screen.
  </Step>
  <Step title="Review the shift summary">
    A summary computed from real data, not from the screen's memory — see the source table below.
  </Step>
  <Step title="Count the cash and enter the counted amount">
    The physical count is the only figure you type at closing.
  </Step>
  <Step title="Add an optional note">
    The reason for any variance, such as "a note torn during collection".
  </Step>
  <Step title="Confirm the close">
    The status and closing time are stamped, the shift is locked against new sales, and the drawer variance is posted as an entry.
  </Step>
</Steps>

**Where the closing summary figures come from:**

| Item | Computed from |
|---|---|
| Invoice count | Non-cancelled POS invoices in the shift |
| Net sales | The sum of invoice totals |
| **Cash payments** | The sum of cash payment rows in the shift |
| Credit amounts | The sum of credit payments — they do not enter the drawer |
| Opening float | As declared at opening |
| **Expected in drawer** | Opening + cash payments |

<Warning>
The equation counts **cash only**. Credit amounts go to the customer's balance and never enter the drawer.
If you compute expected from total sales instead of cash, you will see a phantom shortfall on every shift
that contains a credit sale.
</Warning>

### The Z report

After closing, the Z report prints in an 80mm template — the shift's official reference document:

| Line | Meaning |
|---|---|
| Cash box / cashier | The shift in question |
| Open / close | The shift's times |
| Invoice count | Completed sales |
| Total sales | Net after discount |
| Discounts / tax | Period totals |
| Cash payments / credit amounts | The payment method split |
| Opening balance | The opening float |
| Expected in drawer | Opening + cash |
| Counted | The physical count |
| **Variance** | Balanced / over / short — colour-coded |
| Notes | What the cashier wrote at closing |

---

## Shift lifecycle

| State | Meaning | What can be done |
|---|---|---|
| **Open** | The user's active shift | Sell, hold, reprint, close |
| **Closed** | The archived shift | View, print the Z report, review — no editing and no selling |

### Closing safety

If a payment happens at the same instant the shift is being closed, the atomic transaction in the checkout
checks the shift status **inside the lock** and fails with a clear message. The result: no orphaned sales
after closing, and no closing that cuts a payment in half.

---

## Posting the drawer variance (`POS-DIFF`)

Closing does not just store the variance; it posts it as an entry under the reference `POS-DIFF-XXXX`,
once per shift. Re-closing does not repeat the entry (idempotent).

| Variance | Entry |
|---|---|
| Short (counted < expected) | Debit inventory shortage `52901` / credit the treasury account |
| Over (counted > expected) | Debit the treasury account / credit inventory surplus `41901` |

A short example of −1,500: debit `52901` **1,500** / credit the box account **1,500**.

Two conditions that cannot be waived:

<AccordionGroup>
  <Accordion title="The cash box must be linked to a ledger account" icon="lock">
    A box with no GL account rejects the close with an explicit message **before** closing, not after:
    "The cash box is not linked to an accounting account — link it first, then close the shift again".
    Bind the box from the cash and treasury settings.
  </Accordion>
  <Accordion title="The fiscal year must be open" icon="clock-rotate-left">
    The variance entry follows the accounting period rules. A closed period blocks posting — open the
    period, or post the variance manually after an administrative settlement.
  </Accordion>
</AccordionGroup>

<Note>
The variance entry reads `default_inventory_shortage` and `default_inventory_surplus` from Default
Accounts. If you bind them to custom accounts for the box, the entry follows the new accounts
automatically.
</Note>

---

## The automatic cash customer

A pure cash sale to a passing customer with no customer card does not require creating a customer by hand.
When saving with no customer, the system provides a `CASH` customer automatically: it searches by name
first, then creates it in a single race-safe statement. The cash invoice carries `paid_amount = total` and
status **paid**, and the customer balance **does not change**.

---

## Full numeric example

| Item | Value (YER) |
|---|---|
| Opening float | 50,000 |
| Shift sales (10 invoices) | 425,000 |
| Of which cash | 320,000 |
| Of which credit (2 registered customers) | 105,000 |
| **Expected in drawer** | 50,000 + 320,000 = **370,000** |
| Counted | 368,500 |
| **Variance** | **−1,500 (short)** |
| Resulting entry | Debit `52901` 1,500 / credit the box 1,500 |

Note that the 105,000 credit never enters expected, and that the variance entry is for the variance amount
only, not the total sales.

---

## Fixed rules

- **Credit never enters the drawer.** Expected counts cash payments only, and credit amounts are a separate line in the report for review.
- **The variance is stored, not recomputed.** Counted, expected, and variance are saved as columns on the shifts table at the moment of closing, so they stay a fixed historical record even if invoices change later.
- **Recurring variances are a warning.** A cashier with repeated shorts needs training or review — not an explanation.
- **Reading is paged on the server**, so the log stays fast with thousands of shifts.

---

## Reading the Z report as an accountant

A Z report is a reconciliation, not a receipt. The correct review order:

<Steps>
  <Step title="Match the cash">
    Counted against expected. The variance should be zero, or small and justified in the notes.
  </Step>
  <Step title="Review the credit">
    Credit amounts are not an error — just verify they went to two registered customers and appear in receivables aging.
  </Step>
  <Step title="Match the invoice count">
    The Z invoice count must equal the number of `POS-` receipts in the shift. A difference of one means an invoice without a receipt, or the reverse.
  </Step>
  <Step title="Inspect the variance entry">
    If there is a variance, find the `POS-DIFF` entry in the journal and confirm both sides balance on accounts `52901`/`41901`.
  </Step>
</Steps>

| What you see | Likely explanation | Decision |
|---|---|---|
| Zero variance every day | Entering "counted = expected" with no physical count | Review the procedure — a real count is rarely perfect |
| A small recurring shortfall | Rounding or coin change | Acceptable if constant and explained |
| A growing shortfall with one cashier | A refund error or a credit sale recorded wrongly | Individual review of the vouchers |
| A large surplus | A drawer expense was not recorded | Check the cash vouchers from the same day |

<Warning>
Typing "counted = expected" without counting defeats the purpose of closing entirely. A variance that does
not show is a deferred variance, not an absent one — and it surfaces later, aggregated into a settlement
you cannot explain.
</Warning>

---

## Common errors and fixes

| Message as shown | Cause | Fix |
|---|---|---|
| "You have an open shift" | A second open for the same user | Close the current one first |
| "The shift does not exist or is closed" | A double close from two screens | Refresh the list — the close happened on the other device |
| "Invalid amount" at opening | A negative or non-numeric amount | Enter a positive number (0 is accepted for an empty drawer) |
| "The cash box is not linked to an accounting account" | The box has no GL account | Bind the box, then close again |
| A large variance day after day | Coin change ignored or a credit sale misrecorded | Review the shift's payment rows in the Z report against the receipts |

---

<Tip>
Keep opening and closing at fixed times so the box's GL account matches your bank statement easily. Print
the Z report and staple it to the paper drawer count — it is what the accountant relies on during review.
</Tip>

---

<CardGroup cols={2}>
  <Card title="Cashier screen" icon="cash-register" href="/en/10-pos/01-terminal">
    Where the shift is opened and closed, and where receipt reports are printed.
  </Card>
  <Card title="POS settings and reports" icon="chart-line" href="/en/10-pos/03-settings-reports">
    Grouping sales by shift and cashier, plus the print and allow toggles.
  </Card>
  <Card title="Default accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    Where the variance entry reads the shortage and surplus accounts from.
  </Card>
  <Card title="Journal entries" icon="file-invoice" href="/en/06-accounting/02-journal-entries">
    How `POS-DIFF` entries appear in the journal and how to check their balance.
  </Card>
</CardGroup>

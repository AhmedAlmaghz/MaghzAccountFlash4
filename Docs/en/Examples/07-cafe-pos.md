---
title: "Example 07 — Al-Diwan Café POS (shifts, variances, and custody)"
sidebarTitle: "Example 07"
description: "Three shifts: a shortage posted as a debit, a match with no entry, and an overage posted as a credit — with a credit sale outside the drawer and a cashier custody settled by expense and cash return, ending with a profit of 297,000 YER."
slug: "en/Examples/07-cafe-pos"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Example 07 — Al-Diwan Café POS (shifts, variances, and custody)

![The shift report and drawer variance](../assets/pos/shifts.png)

<Info>
The rule this example enforces: **the drawer holds cash only**. A credit sale never enters the variance, whatever its size, and a
custody is not an expense until it is settled. Every variance is posted by its direction — a shortage as a debit and an overage as a credit —
not into one net account.
</Info>

| Item | Value |
|---|---|
| Base currency | YER |
| Tax jurisdiction | `YE` |
| Point of sale | `POS-01` |

---

## Shift chain

```mermaid
flowchart LR
    O["Open the drawer 500,000"] --> Z1["Shift 1, cash 250,000 and credit 60,000"]
    Z1 --> D1["Counted 248,000, shortage 2,000 to 52901"]
    D1 --> Z2["Shift 2, cash 180,000"]
    Z2 --> M2{"Counted = expected?"}
    M2 -->|"Yes"| N2["No variance entry"]
    N2 --> Z3["Shift 3, cash 90,000"]
    Z3 --> D3["Counted 91,000, overage 1,000 to 41901"]
    D3 --> ADV["Custody 50,000: expense 30,000, return 20,000"]
```

## Master data

| Element | Detail |
|---|---|
| Cash box | `CB-CAFE` → `11101` — drawer float 500,000 |
| Customers | Walk-in customer + Al-Jiwar Co. (credit) |
| Supplier | Coffee and milk supplier (credit) |
| Employee | Khaled — cashier, custody 50,000 |
| Products | Coffee (kg/bag × 10), milk (L/carton × 12), cups (cup/bundle × 50) |
| Warehouse | Café warehouse |

<Note>
Shift variance = **expected cash − counted cash**, and expected cash is the shift's cash sales only; the drawer float of
500,000 is excluded because it returns exactly as it was. Credit sales deduct stock and post to `11201` but never touch
the drawer, so they enter neither the expected nor the counted figure.
</Note>

## Opening balance (01-01)

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 500,000 | |
| Capital `31101` | | 500,000 |

## Dated transactions

| Date | Document | Transaction | Amount (YER) |
|---|---|---|---:|
| 01-02 | Purchase invoice | Coffee in cash | 300,000 |
| 01-05 | Shift 1 | Cash sales — cost 100,000 | 250,000 |
| 01-05 | Shift 1 | Credit sale to Al-Jiwar Co. — cost 24,000 | 60,000 |
| 01-05 | Shift close | Expected 250,000, counted 248,000 — shortage | 2,000 |
| 01-12 | Shift 2 | Cash sales — cost 72,000, count matched | 180,000 |
| 01-15 | Payment voucher | Packaging in cash | 20,000 |
| 01-18 | Purchase invoice | Coffee on credit | 120,000 |
| 01-20 | Payment voucher | Coffee supplier payment | 120,000 |
| 01-22 | Shift 3 | Cash sales — cost 36,000 | 90,000 |
| 01-22 | Shift close | Expected 90,000, counted 91,000 — overage | 1,000 |
| 01-25 | Custody | Cashier custody | 50,000 |
| 01-28 | Custody settlement | Expense 30,000 from custody + 20,000 returned to the box | 50,000 |

## Entry path

<Steps>
  <Step title="Prepare the box and the point of sale">
    `CB-CAFE` with a drawer float of 500,000, and terminal `POS-01` linked to the warehouse and cash boxes.
  </Step>
  <Step title="Post the goods purchase">
    Coffee in cash 300,000 to `11301`, then the cash and credit sales from the first shift.
  </Step>
  <Step title="Close the first shift">
    Expected = cash only; counted 248,000 gives a shortage of 2,000 to `52901` as a debit.
  </Step>
  <Step title="Close the second shift with no variance entry">
    The count matched, and a zero variance creates no entry. Do not enter a zero-amount entry.
  </Step>
  <Step title="Close the third shift">
    Counted 91,000 against an expected 90,000 gives an overage of 1,000 to `41901` as a credit.
  </Step>
  <Step title="Settle the cashier custody">
    Expense 30,000 + cash returned 20,000 against closing the custody of 50,000, then `CLS-2026`.
  </Step>
</Steps>

---

## Posted entries

| Ref | Description | Debit | Credit |
|---|---|---:|---:|
| OPEN | Drawer float | 500,000 | 500,000 |
| P-01 | Goods: `11301` / `11101` | 300,000 | 300,000 |
| Z1-01 | Cash sale: `11101` / `41101` | 250,000 | 250,000 |
| Z1-01C | Cost: `51101` / `11301` | 100,000 | 100,000 |
| Z1-02 | Credit sale: `11201` / `41101` | 60,000 | 60,000 |
| Z1-02C | Cost: `51101` / `11301` | 24,000 | 24,000 |
| Z1-DIFF | Close shortage: `52901` / `11101` | 2,000 | 2,000 |
| Z2-01 | Cash sale: `11101` / `41101` | 180,000 | 180,000 |
| Z2-01C | Cost: `51101` / `11301` | 72,000 | 72,000 |
| X-01 | Packaging: `52301` / `11101` | 20,000 | 20,000 |
| P-02 | Coffee on credit: `11301` / `21101` | 120,000 | 120,000 |
| V-02 | Supplier payment: `21101` / `11101` | 120,000 | 120,000 |
| Z3-01 | Cash sale: `11101` / `41101` | 90,000 | 90,000 |
| Z3-01C | Cost: `51101` / `11301` | 36,000 | 36,000 |
| Z3-OVER | Close overage: `11101` / `41901` | 1,000 | 1,000 |
| AD-01 | Custody: `11202` / `11101` | 50,000 | 50,000 |
| AD-02 | Settlement: `52301` 30,000 + `11101` 20,000 / `11202` | 50,000 | 50,000 |

<Note>
Shift 2 created no variance entry because the count matched exactly — a zero variance has no entry. That is correct
behaviour, not an omission; creating a zero-amount entry is an accounting error, not a precaution.
</Note>

### Reconciling the three shifts

| Shift | Cash | Credit | Expected | Counted | Variance | Entry |
|---|---:|---:|---:|---:|---:|---|
| 1 | 250,000 | 60,000 | 250,000 | 248,000 | (2,000) | `52901` debit |
| 2 | 180,000 | — | 180,000 | 180,000 | 0 | no entry |
| 3 | 90,000 | — | 90,000 | 91,000 | +1,000 | `41901` credit |

---

## Trial balance

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 549,000 | |
| Customers `11201` | 60,000 | |
| Inventory `11301` (300,000 + 120,000 − 100,000 − 24,000 − 72,000 − 36,000) | 188,000 | |
| Capital `31101` | | 500,000 |
| Sales `41101` (250,000 + 60,000 + 180,000 + 90,000) | | 580,000 |
| Cash overage `41901` | | 1,000 |
| Cost of sales `51101` (100,000 + 24,000 + 72,000 + 36,000) | 232,000 | |
| Miscellaneous expenses `52301` (20,000 + 30,000) | 50,000 | |
| Cash shortage `52901` | 2,000 | |
| **Total** | **1,081,000** | **1,081,000** |

The supplier is zero (120,000 − 120,000) and the custody is zero (50,000 − 50,000) — their absence from the trial balance
is the sign of a complete settlement.

## Income statement

| Item | Amount (YER) |
|---|---:|
| Sales 580,000 + overage 1,000 | 581,000 |
| Cost of sales | (232,000) |
| **Gross profit** | **349,000** |
| Packaging and custody expense 50,000 + cash shortage 2,000 | (52,000) |
| **Net profit** | **297,000** |

## Balance sheet

| Item | Amount (YER) |
|---|---:|
| Cash 549,000 + customers 60,000 + inventory 188,000 | 797,000 |
| Capital 500,000 + profit 297,000 | (797,000) |
| **Difference** | **0** |

## Cash flow

| Item | Amount (YER) |
|---|---:|
| Opening balance | 500,000 |
| Receipts (250,000 + 180,000 + 90,000 + custody returned 20,000) | 540,000 |
| Payments (goods 300,000 + packaging 20,000 + supplier 120,000 + custody 50,000) | (490,000) |
| Drawer variances (shortage 2,000 − overage 1,000) | (1,000) |
| **Closing balance** | **549,000** |

---

## Closing entry `CLS-2026`

| Account | Debit | Credit |
|---|---:|---:|
| Sales `41101` | 580,000 | |
| Cash overage `41901` | 1,000 | |
| Cost of sales `51101` | | 232,000 |
| Miscellaneous `52301` | | 50,000 |
| Cash shortage `52901` | | 2,000 |
| Retained earnings `32101` | | 297,000 |
| **Total** | **581,000** | **581,000** |

**Result:** after the close the trial balance is 797,000. The supplier and the custody are both zero — two temporary accounts
closed by the complete settlement, not by a manual write-off.

---

## What can go wrong?

<AccordionGroup>
  <Accordion title="Every shift looks short" icon="cash-register">
    You put the credit sale into the expected figure. Expected = opening + cash sales only, because the 60,000 credit never
    entered the drawer. Including it makes the variance negative every shift for no reason.
  </Accordion>

  <Accordion title="Shortage and overage in one account" icon="filter">
    Merging them hides the nature of the difference and makes drawer review meaningless. The shortage in `52901` is an expense,
    and the overage in `41901` is other income — two directions that are never summed.
  </Accordion>

  <Accordion title="The custody stayed at 50,000 after settlement" icon="users">
    You settled the custody with the expense alone. The correct settlement has three sides: an expense of 30,000, a cash
    return of 20,000 to the box, and closing the custody of 50,000. Omitting the return inflates the expense and hides the returned cash.
  </Accordion>

  <Accordion title="The supplier stayed at 120,000" icon="truck">
    The payment was made in cash but not linked to the invoice. The total balance stays correct in sum only if another invoice
    is open, but its distribution across invoices is wrong.
  </Accordion>

  <Accordion title="The most common error: recording the shortage twice" icon="triangle-exclamation">
    Entering the shortage by hand and then closing the shift automatically posts the difference twice. Choose one method:
    either the automatic close, or a manual adjustment — not both.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Shifts" icon="cash-register" href="/en/10-pos/02-shifts">
    Opening and closing a shift, the Z report, and how the drawer variance is computed.
  </Card>
  <Card title="The till screen" icon="receipt" href="/en/10-pos/01-terminal">
    The F2/F9/F10 shortcuts and the full sale path from order to payment.
  </Card>
  <Card title="Example 01 — Retail store" icon="tag" href="/en/Examples/01-retail-store">
    A complete trading cycle with no shifts and no drawer variances.
  </Card>
</CardGroup>

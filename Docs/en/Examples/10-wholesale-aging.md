---
title: "Example 10 — Al-Nokhba Wholesale (credit, discount, aging, and an advance)"
sidebarTitle: "Example 10"
description: "Two credit customers and a third converted with no invoice, a discount allowed of 50,000, sales and purchase returns, and a driver's advance settled with fuel and a cash return — with aging of 750,000 matching the customer balance exactly."
slug: "en/Examples/10-wholesale-aging"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Example 10 — Al-Nokhba Wholesale (credit, discount, aging, and an advance)

![Customer balances and the statement of account](../assets/sales/customers.png)

<Info>
The closing example: testing that **receivables aging** reconciles with the **customer account balance** in the trial balance. When the
two figures differ, you are looking at an invoice with no due date or a document stuck outside the period. It also tests that a
discount allowed reduces revenue and does not increase expense.
</Info>

| Item | Value |
|---|---|
| Base currency | YER |
| Tax jurisdiction | `YE` |
| Valuation method | Weighted average |

---

## Transaction chain

```mermaid
flowchart LR
    P["Credit purchase 2,000,000"] --> I["11301 Inventory"]
    P --> S["21101 Suppliers"]
    I --> A["Credit sale A 1,500,000"]
    I --> B["Credit sale B 1,000,000"]
    A --> RA["Collection 1,000,000"]
    A --> SRA["Return 200,000"]
    B --> RB["Collection 500,000"]
    B --> D["Discount allowed 50,000"]
    RA --> AG["Aging 750,000"]
    SRA --> AG
    RB --> AG
    D --> AG
    AG --> V{"Equals the 11201 balance?"}
    V -->|"Yes"| CLS["CLS-2026"]
    V -->|"No"| FIX["Check the due dates"]
```

## Master data

| Element | Detail |
|---|---|
| Cash box | `CB-MAIN` → `11101` |
| Customers | A: Al-Nasr Grocery (credit) — B: Al-Salam Supermarket (credit) — C: Gulf Foundation (converted, no invoice) |
| Supplier | Main supplier (credit) |
| Employee | Distribution driver, advance 60,000 |
| Products | Flour (bag/sack × 20), sugar (bag/sack × 20), oil (bottle/carton × 6) |
| Warehouse | Wholesale warehouse |

<Note>
The discount allowed in this example is an **early-payment discount** at the invoice header, not a line discount.
Since v0.36.8/9 line-level discount and tax were removed, so every discount lands in one clear account.
</Note>

## Opening balance (01-01)

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 4,000,000 | |
| Inventory `11301` | 3,000,000 | |
| Capital `31101` | | 7,000,000 |

## Dated transactions

| Date | Document | Transaction | Amount (YER) |
|---|---|---|---:|
| 01-03 | Purchase invoice | On credit | 2,000,000 |
| 01-05 | Sales invoice | Credit to customer B — cost 600,000 | 1,000,000 |
| 01-08 | Sales invoice | Credit to customer A — cost 900,000 | 1,500,000 |
| 01-12 | Receipt voucher | Partial collection from A | 1,000,000 |
| 01-15 | Discount allowed | Early payment from B | 50,000 |
| 01-18 | Sales return | From A — cost 120,000 | 200,000 |
| 01-20 | Payment voucher | Supplier payment | 1,500,000 |
| 01-22 | Receipt voucher | Collection from B | 500,000 |
| 01-25 | Purchase return | Damaged items | 200,000 |
| 01-27 | Employee advance | Driver's advance | 60,000 |
| 01-30 | Advance settlement | Fuel 25,000 from the advance + 35,000 returned in cash | 60,000 |
| 01-31 | Payment voucher | Salaries in cash | 250,000 |

## Entry path

<Steps>
  <Step title="Enter the three customers">
    A and B on credit with a specific due date, and C a converted customer with no invoice and no balance.
  </Step>
  <Step title="Post the purchase and the two sales">
    2,000,000 purchase, then 1,500,000 to customer A and 1,000,000 to customer B, with a cost entry for each sale.
  </Step>
  <Step title="Record the collection, the discount, and the return">
    A collection of 1,000,000 from A, a discount of 50,000 for B in `41201`, and a return of 200,000 from A.
  </Step>
  <Step title="Settle the driver's advance">
    Fuel 25,000 as an expense + 35,000 returned in cash against closing the advance of 60,000.
  </Step>
  <Step title="Produce the receivables aging">
    Dated on an accrual basis; the total of 750,000 must equal the `11201` balance exactly.
  </Step>
  <Step title="Close after reconciling">
    Do not close the period before the two figures match — a difference means a stuck document or a missing date.
  </Step>
</Steps>

---

## Posted entries

| Ref | Description | Debit | Credit |
|---|---|---:|---:|
| OPEN | Opening | 7,000,000 | 7,000,000 |
| P-01 | Purchase: `11301` / `21101` | 2,000,000 | 2,000,000 |
| S-A | Sale A: `11201` / `41101` | 1,500,000 | 1,500,000 |
| S-AC | Cost: `51101` / `11301` | 900,000 | 900,000 |
| S-B | Sale B: `11201` / `41101` | 1,000,000 | 1,000,000 |
| S-BC | Cost: `51101` / `11301` | 600,000 | 600,000 |
| R-A | Collection: `11101` / `11201` | 1,000,000 | 1,000,000 |
| D-B | Discount: `41201` / `11201` | 50,000 | 50,000 |
| SR-A | Return: `41103` / `11201` | 200,000 | 200,000 |
| SR-AC | Cost reversal: `11301` / `51101` | 120,000 | 120,000 |
| V-01 | Supplier payment: `21101` / `11101` | 1,500,000 | 1,500,000 |
| R-B | Collection B: `11101` / `11201` | 500,000 | 500,000 |
| PR-01 | Purchase return: `21101` / `11301` | 200,000 | 200,000 |
| AD-01 | Advance: `11202` / `11101` | 60,000 | 60,000 |
| AD-02 | Settlement: `52401` 25,000 + `11101` 35,000 / `11202` | 60,000 | 60,000 |
| X-01 | Salaries: `52101` / `11101` | 250,000 | 250,000 |

<Note>
`41201` is a **contra-revenue** account, debited to reduce net revenue. Classifying it under expenses inflates the gross profit
and falsely raises the sales margin, because the discount is part of the sale, not of operations.
</Note>

---

## Receivables aging (as of 06-02)

| Customer | Invoice | 0–30 | 31–60 | Total |
|---|---|---:|---:|---:|
| A (1,500,000 − 1,000,000 − 200,000) | 01-08 | 300,000 | | 300,000 |
| B (1,000,000 − 50,000 − 500,000) | 01-05 | | 450,000 | 450,000 |
| **Total** | | **300,000** | **450,000** | **750,000** |

The bucketing rests on the due date: invoice A (01-08) is 29 days old at the report date so it falls in 0–30, and invoice B (01-05)
is 32 days old so it falls in 31–60. Moving the report date by one day shifts the distribution without changing the total —
exactly what makes the reconciliation a real test.

<Warning>
Do not build the aging from the creation date when the due date differs. An invoice with 30-day terms falls in the correct bucket
by its due date, not by the day it was issued.
</Warning>

## Trial balance

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` (4,000,000 + 1,000,000 − 1,500,000 − 250,000 + 500,000 − 60,000 + 35,000) | 3,725,000 | |
| Customers `11201` | 750,000 | |
| Inventory `11301` (3,000,000 + 2,000,000 − 900,000 − 600,000 + 120,000 − 200,000) | 3,420,000 | |
| Suppliers `21101` (2,000,000 − 1,500,000 − 200,000) | | 300,000 |
| Capital `31101` | | 7,000,000 |
| Sales `41101` | | 2,500,000 |
| Sales returns `41103` | 200,000 | |
| Discount allowed `41201` | 50,000 | |
| Cost of sales `51101` (900,000 + 600,000 − 120,000) | 1,380,000 | |
| Salaries `52101` | 250,000 | |
| Transport and freight (fuel) `52401` | 25,000 | |
| **Total** | **9,800,000** | **9,800,000** |

The advance is zero (60,000 − 60,000), and customer C has no balance — converting a lead alone creates no receivable.

## Income statement

| Item | Amount (YER) |
|---|---:|
| Sales 2,500,000 − returns 200,000 − discount 50,000 | 2,250,000 |
| Cost of sales | (1,380,000) |
| **Gross profit** | **870,000** |
| Salaries 250,000 + fuel 25,000 | (275,000) |
| **Net profit** | **595,000** |

## Balance sheet

| Item | Amount (YER) |
|---|---:|
| Cash 3,725,000 + customers 750,000 + inventory 3,420,000 | 7,895,000 |
| Suppliers | (300,000) |
| Capital 7,000,000 + profit 595,000 | (7,595,000) |
| **Difference** | **0** |

## Cash flow

| Item | Amount (YER) |
|---|---:|
| Opening balance | 4,000,000 |
| Receipts (1,000,000 + 500,000 + advance returned 35,000) | 1,535,000 |
| Payments (supplier 1,500,000 + salaries 250,000 + advance 60,000) | (1,810,000) |
| **Closing balance** | **3,725,000** |

---

## Closing entry `CLS-2026`

| Account | Debit | Credit |
|---|---:|---:|
| Sales `41101` | 2,500,000 | |
| Sales returns `41103` | | 200,000 |
| Discount allowed `41201` | | 50,000 |
| Cost of sales `51101` | | 1,380,000 |
| Salaries `52101` | | 250,000 |
| Transport and freight `52401` | | 25,000 |
| Retained earnings `32101` | | 595,000 |
| **Total** | **2,500,000** | **2,500,000** |

**Result:** after the close the trial balance is 7,895,000. The aging of 750,000 equals the `11201` balance, which is the
example's success condition: if the two figures differ, the error is in a due date or a document outside the period.

---

## What can go wrong?

<AccordionGroup>
  <Accordion title="Aging does not equal 750,000" icon="chart-line">
    300,000 + 450,000 = 750,000 and matches `11201`. Any difference means an invoice with no due date,
    or a document posted with a date outside the period selected in the report.
  </Accordion>

  <Accordion title="Suppliers showed 500,000" icon="truck">
    You forgot the 200,000 purchase return: 2,000,000 − 1,500,000 − 200,000 = 300,000. The return reduces
    inventory and extinguishes the supplier payable in the same entry.
  </Accordion>

  <Accordion title="The advance stayed at 60,000" icon="coins">
    The settlement needs three sides: fuel 25,000 as an expense, 35,000 returned in cash to the box,
    and closing the advance of 60,000. Settling with fuel alone inflates the expense and hides the returned cash.
  </Accordion>

  <Accordion title="The discount was recorded as an expense" icon="percent">
    The discount allowed in `41201` reduces revenue and does not increase expense. Classifying it as an expense inflates the
    gross profit and distorts the sales margin, leaving net profit correct only by accident.
  </Accordion>

  <Accordion title="An invoice appeared for customer C" icon="users">
    Converting a lead to a customer creates no receivable and no revenue. Revenue is recognized by a posted invoice after an
    actual order; a phantom invoice corrupts the aging reconciliation.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Customers" icon="users" href="/en/08-sales/01-customers">
    Opening balances, credit limits, and the statement of account for each customer.
  </Card>
  <Card title="Sales returns" icon="receipt" href="/en/08-sales/04-sales-returns">
    How a return puts the quantity back into inventory and lowers the receivable together.
  </Card>
  <Card title="The receivables aging report" icon="chart-line" href="/en/14-reports/02-reports-hub">
    The time bucket of each invoice and its match with the customer balance in the trial balance.
  </Card>
</CardGroup>

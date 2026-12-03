---
title: "Example 02 — Al-Ofok Import Co. (foreign currency and exchange differences)"
sidebarTitle: "Example 02"
description: "USD documents with a YER ledger: booking at the invoice rate, a realized gain and loss, a purchase return, a transfer between two boxes, and a revaluation — ending with a profit of 2,500,000 YER."
slug: "en/Examples/02-import-fx"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Example 02 — Al-Ofok Import Co. (foreign currency and exchange differences)

![Currency and exchange rate settings](../assets/settings/currencies.png)

<Info>
One rule governs every foreign-currency transaction: **the debt is recorded at the invoice rate, not the settlement rate**.
The gap between the two rates is an exchange gain or loss — realized when paid, unrealized at revaluation.
Confusing them is the most common error in import companies, and its effect lands in `52902`, not in revenue.
</Info>

| Item | Value |
|---|---|
| Base currency | YER |
| Dealing currency | USD at 1,500 |
| Tax jurisdiction | `YE` |

---

## Transaction chain

```mermaid
flowchart LR
    A["Purchase 10,000 USD at 1,500"] --> B["11301 Inventory 15,000,000"]
    A --> C["21101 Suppliers 15,000,000"]
    B --> D["Sale 8,000 USD at 1,500"]
    D --> E["11201 Customers 12,000,000"]
    E --> F["Receipt 5,000 USD at 1,600"]
    F --> G["Gain 500,000 credit 52902"]
    C --> H["Payment 6,000 USD at 1,600"]
    H --> I["Loss 600,000 debit 52902"]
    G --> J["Revaluation 31-01"]
    I --> J
    J --> K["CLS-2026"]
```

## Master data

| Element | Detail |
|---|---|
| Cash boxes | `CB-MAIN` → `11101`, `BNK-INTL` import account → `11102` |
| Customers | Gulf Trading (USD, credit) |
| Supplier | Asia Foods (USD, credit) |
| Employee | Salem Bazaraa — accountant and customs clearer |
| Products | Basmati rice 20kg (bag/ton × 50), sugar 50kg (bag/ton × 20) |
| Warehouse | Aden Port — free zone |

<Note>
The product is stored in the base unit (the bag), and the conversion factor (50 bags to the ton) is frozen on the document
the moment it is created. Buying by the ton in January and changing the factor in March does not change January's document.
</Note>

## Opening balance (01-01)

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 10,000,000 | |
| Capital `31101` | | 10,000,000 |

## Dated transactions

| Date | Document | Transaction | Amount (YER) |
|---|---|---|---:|
| 01-04 | Purchase invoice | 10,000 USD × 1,500 on credit | 15,000,000 |
| 01-07 | Sales invoice | 8,000 USD × 1,500 on credit — cost 9,000,000 | 12,000,000 |
| 01-12 | Receipt voucher | 5,000 USD at 1,600 — received 8,000,000 | 8,000,000 |
| 01-15 | Payment voucher | 6,000 USD at 1,600 — paid 9,600,000 | 9,600,000 |
| 01-20 | Payment voucher | Salaries in cash | 400,000 |
| 01-25 | Purchase return | 1,000 USD of damaged goods × 1,500 | 1,500,000 |
| 01-28 | Box transfer | From the main box to the import account | 2,000,000 |
| 01-31 | Revaluation | Receivables 3,000 USD × 1,650, payables 3,000 USD × 1,650 | — |

## Entry path

<Steps>
  <Step title="Define the currency and the rate">
    USD at 1,500 on the document date. The rate is frozen on the invoice, and changing it later does not revalue that invoice.
  </Step>
  <Step title="Enter the purchase invoice in dollars">
    The fields are entered in dollars and the ledger is booked in rials at the invoice date rate: 10,000 × 1,500.
  </Step>
  <Step title="Sell at the same invoice rate">
    8,000 USD × 1,500 = 12,000,000. Do not use today's rate; the receivable records the debt's value when it arose.
  </Step>
  <Step title="Record the receipt and payment at the execution rate">
    The receipt voucher at 5,000 × 1,600 and the payment voucher at 6,000 × 1,600 — with the difference to `52902` by direction.
  </Step>
  <Step title="Enter the return and the transfer">
    The purchase return reduces inventory and the payable, and the transfer between boxes is an internal movement with no cash-flow effect.
  </Step>
  <Step title="Run the revaluation at month end">
    Revalue the open foreign balances at the closing rate and record the difference in `52902` before `CLS-2026`.
  </Step>
</Steps>

---

## Posted entries

| Ref | Description | Debit | Credit |
|---|---|---:|---:|
| OPEN | Opening | 10,000,000 | 10,000,000 |
| P-01 | Purchase: `11301` / `21101` | 15,000,000 | 15,000,000 |
| S-01 | Sale: `11201` / `41101` | 12,000,000 | 12,000,000 |
| S-01C | Cost: `51101` / `11301` | 9,000,000 | 9,000,000 |
| R-01 | Receipt: `11101` 8,000,000 / `11201` 7,500,000 + `52902` 500,000 | 8,000,000 | 8,000,000 |
| V-01 | Payment: `21101` 9,000,000 + `52902` 600,000 / `11101` 9,600,000 | 9,600,000 | 9,600,000 |
| X-01 | Salaries: `52101` / `11101` | 400,000 | 400,000 |
| PR-01 | Purchase return: `21101` / `11301` | 1,500,000 | 1,500,000 |
| T-01 | Transfer: `11102` / `11101` | 2,000,000 | 2,000,000 |
| FX-01 | Revalue receivables: `11201` / `52902` | 450,000 | 450,000 |
| FX-02 | Revalue payables: `52902` / `21101` | 450,000 | 450,000 |

### How the difference is calculated

| Document | Booked in the ledger | Actually paid or received | Difference | Account |
|---|---:|---:|---:|---|
| R-01 | 5,000 × 1,500 = 7,500,000 | 8,000,000 | 500,000 gain | `52902` credit |
| V-01 | 6,000 × 1,500 = 9,000,000 | 9,600,000 | 600,000 loss | `52902` debit |
| FX-01 | 3,000 × 1,500 = 4,500,000 | 3,000 × 1,650 = 4,950,000 | 450,000 gain | `11201` debit |
| FX-02 | 3,000 × 1,500 = 4,500,000 | 3,000 × 1,650 = 4,950,000 | 450,000 loss | `21101` credit |

<Warning>
Direction is everything: **receiving more than booked is a credit gain**, and **paying more than booked is a debit loss**.
Reversing the direction flips the profit twice — once when recording and once in the statement.
</Warning>

---

## Trial balance

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` (10,000,000 + 8,000,000 − 9,600,000 − 400,000 − 2,000,000) | 6,000,000 | |
| Import account `11102` | 2,000,000 | |
| Customers `11201` (12,000,000 − 7,500,000 + 450,000) | 4,950,000 | |
| Inventory `11301` (15,000,000 − 9,000,000 − 1,500,000) | 4,500,000 | |
| Suppliers `21101` (15,000,000 − 9,000,000 − 1,500,000 + 450,000) | | 4,950,000 |
| Capital `31101` | | 10,000,000 |
| Sales `41101` | | 12,000,000 |
| Cost of sales `51101` | 9,000,000 | |
| Salaries `52101` | 400,000 | |
| FX differences `52902` (losses 1,050,000 − gains 950,000) | 100,000 | |
| **Total** | **26,950,000** | **26,950,000** |

The foreign balances stayed at 3,000 USD on each side: sales 8,000 with a receipt of 5,000, and purchases 10,000 with a
payment of 6,000 and a return of 1,000. So their rial values match, and so do their revaluation differences.

## Income statement

| Item | Amount (YER) |
|---|---:|
| Sales | 12,000,000 |
| Cost of sales | (9,000,000) |
| **Gross profit** | **3,000,000** |
| Net exchange differences (gains 950,000 − losses 1,050,000) | (100,000) |
| Salaries | (400,000) |
| **Net profit** | **2,500,000** |

## Balance sheet

| Item | Amount (YER) |
|---|---:|
| Cash 6,000,000 + import 2,000,000 + customers 4,950,000 + inventory 4,500,000 | 17,450,000 |
| Suppliers | (4,950,000) |
| Capital 10,000,000 + profit 2,500,000 | (12,500,000) |
| **Difference** | **0** |

## Cash flow

| Item | Amount (YER) |
|---|---:|
| Opening balance (both boxes) | 10,000,000 |
| Receipts | 8,000,000 |
| Payments (supplier 9,600,000 + salaries 400,000) | (10,000,000) |
| **Closing balance** | **8,000,000** |

<Warning>
The transfer between the two boxes (2,000,000) is an **internal** cash movement, so it appears as neither a receipt nor a
payment. Putting it in the cash flow inflates both sides with no real effect and hides that the company consumed operating cash.
</Warning>

---

## Closing entry `CLS-2026`

| Account | Debit | Credit |
|---|---:|---:|
| Sales `41101` | 12,000,000 | |
| Cost of sales `51101` | | 9,000,000 |
| Salaries `52101` | | 400,000 |
| FX differences `52902` | | 100,000 |
| Retained earnings `32101` | | 2,500,000 |
| **Total** | **12,000,000** | **12,000,000** |

**Result:** after the close the trial balance is 17,450,000. Debit: 6,000,000 + 2,000,000 + 4,950,000 + 4,500,000.
Credit: suppliers 4,950,000 + capital 10,000,000 + retained earnings 2,500,000.

---

## What can go wrong?

<AccordionGroup>
  <Accordion title="The supplier balance is not 4,950,000" icon="truck">
    15,000,000 purchase − 9,000,000 payment − 1,500,000 return + 450,000 revaluation. Forgetting the revaluation
    shortens the balance by exactly 450,000, which is the first thing to check.
  </Accordion>

  <Accordion title="Inventory showed 6,000,000 instead of 4,500,000" icon="warehouse">
    The return was entered as a payment or receipt voucher with no stock effect. A purchase return must reduce `11301`
    and extinguish part of the supplier payable in the same entry.
  </Accordion>

  <Accordion title="The payment was recorded at the invoice rate and the loss vanished" icon="coins">
    When settling at a different rate, the amount actually paid is the debit to the supplier account, the amount previously
    booked is the credit, and the difference goes to `52902`. Applying the invoice rate erases the difference and records the
    debt at an amount never agreed.
  </Accordion>

  <Accordion title="The cash flow showed 6,000,000" icon="chart-line">
    You counted one box and forgot the import account. The cash balance is the sum of the boxes = 8,000,000,
    and 6,000,000 is `CB-MAIN` alone after the transfer.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Multi-currency" icon="coins" href="/en/16-multicurrency/index">
    How currencies and exchange rates are defined and foreign documents are booked at the source.
  </Card>
  <Card title="Currency revaluation" icon="arrows-rotate" href="/en/16-multicurrency/02-fx-revaluation">
    The unrealized difference: when it is recognized and when it is reversed in the next period.
  </Card>
  <Card title="Example 06 — Pharmacy FIFO" icon="warehouse" href="/en/Examples/06-pharmacy-fifo">
    Inventory cost by purchase layer and its effect on a return.
  </Card>
</CardGroup>

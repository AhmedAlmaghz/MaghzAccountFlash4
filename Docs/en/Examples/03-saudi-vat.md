---
title: "Example 03 — Riyadh Trading Co. (15% VAT and the VAT return)"
sidebarTitle: "Example 03"
description: "A Saudi company: separating input tax 21302 from output tax 21301, returns that reduce the tax, and a return that ends with a refundable balance of 15,000 SAR rather than a payment."
slug: "en/Examples/03-saudi-vat"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.17"
author: "Ahmed Almaghz"
---

# Example 03 — Riyadh Trading Co. (15% VAT and the VAT return)

![VAT settings](../assets/settings/vat.png)

<Info>
Tax as it is actually computed: at the invoice header after discount, and on two separate accounts — input `21302`
and output `21301` — not one net account. The result here is a **refundable balance**, not a payment, which surprises
anyone used to summing `vat_amount` from invoice headers instead of reading the balances.
</Info>

| Item | Value |
|---|---|
| Base currency | SAR |
| Tax jurisdiction | `SA` — 15% |

---

## Tax chain

```mermaid
flowchart LR
    P["Purchase 2,000,000 + 300,000"] --> I["21302 debit 300,000"]
    S["Sale 2,000,000 + 300,000"] --> O["21301 credit 300,000"]
    SR["Sales return 200,000 + 30,000"] --> O2["21301 reduced 30,000"]
    PR["Purchase return 100,000 + 15,000"] --> I2["21302 reduced 15,000"]
    I --> N1["Net input 285,000"]
    I2 --> N1
    O --> N2["Net output 270,000"]
    O2 --> N2
    N1 --> R{"Difference"}
    N2 --> R
    R -->|"270,000 below 285,000"| X["Refundable balance 15,000"]
```

<Note>
Tax is computed at the **invoice header only**. Since v0.36.8/9 line-level discount and tax were removed, so the system
has no line discount that shifts the tax base and no separate tax line.
</Note>

## Master data

| Element | Detail |
|---|---|
| Cash box | `CB-MAIN` → `11101` |
| Customer | Riyadh Foundation (credit) |
| Supplier | Gulf Supplier (credit) |
| Employee | Fahd Al-Otaibi — salesperson, advance due 30,000 |
| Product | 32-inch screens (unit/carton × 4) |
| Warehouse | Riyadh main |
| Lead | Al-Mustaqbal Co. — converted to a customer with no invoice |

## Opening balance (01-01)

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 3,000,000 | |
| Capital `31101` | | 3,000,000 |

## Dated transactions

| Date | Document | Transaction | Amount (SAR) |
|---|---|---|---:|
| 01-04 | Purchase invoice | Credit 2,000,000 + tax 300,000 | 2,300,000 |
| 01-07 | Sales invoice | Credit 2,000,000 + tax 300,000 — cost 1,200,000 | 2,300,000 |
| 01-12 | Receipt voucher | Partial collection, linked | 2,000,000 |
| 01-15 | Sales return | 200,000 + tax 30,000 — cost 120,000 | 230,000 |
| 01-18 | Purchase return | 100,000 + tax 15,000 | 115,000 |
| 01-20 | Payment voucher | Supplier payment, linked | 1,000,000 |
| 01-25 | Payment vouchers | Rent 100,000 + salaries 250,000 | 350,000 |
| 01-28 | Employee advance | Advance to the salesperson, still outstanding | 30,000 |

## Entry path

<Steps>
  <Step title="Set the 15% tax jurisdiction">
    Jurisdiction `SA` and a tax type at 15%, and confirm `default_vat_output` and `default_vat_input` are bound.
  </Step>
  <Step title="Post the purchase invoice">
    2,000,000 to inventory + 300,000 to `21302` as a debit, with a payable of 2,300,000 to the supplier.
  </Step>
  <Step title="Post the sales invoice">
    A receivable of 2,300,000 as a debit, revenue 2,000,000 as a credit, and `21301` 300,000 as a credit, with the cost entry.
  </Step>
  <Step title="Record both returns">
    The sales return reduces `21301` by 30,000 and the purchase return reduces `21302` by 15,000 — each in its own account.
  </Step>
  <Step title="Read the return from the balances">
    270,000 output against 285,000 input, giving a refundable balance of 15,000 carried into the next period.
  </Step>
  <Step title="Close the period with no cash payment">
    Do not record a tax payment; the refundable balance offsets next period's tax.
  </Step>
</Steps>

---

## Posted entries

| Ref | Description | Debit | Credit |
|---|---|---:|---:|
| OPEN | Opening | 3,000,000 | 3,000,000 |
| P-01 | Purchase: `11301` 2,000,000 + `21302` 300,000 / `21101` | 2,300,000 | 2,300,000 |
| S-01 | Sale: `11201` / `41101` 2,000,000 + `21301` 300,000 | 2,300,000 | 2,300,000 |
| S-01C | Cost: `51101` / `11301` | 1,200,000 | 1,200,000 |
| R-01 | Collection: `11101` / `11201` | 2,000,000 | 2,000,000 |
| SR-01 | Return: `41103` 200,000 + `21301` 30,000 / `11201` | 230,000 | 230,000 |
| SR-01C | Cost reversal: `11301` / `51101` | 120,000 | 120,000 |
| PR-01 | Purchase return: `21101` / `11301` 100,000 + `21302` 15,000 | 115,000 | 115,000 |
| V-02 | Supplier payment: `21101` / `11101` | 1,000,000 | 1,000,000 |
| X-01 | Rent: `52201` / `11101` | 100,000 | 100,000 |
| X-02 | Salaries: `52101` / `11101` | 250,000 | 250,000 |
| AD-01 | Advance: `11202` / `11101` | 30,000 | 30,000 |

<Note>
A return reverses the tax **in the same account** where it was recorded: the sales return reduces `21301`, and the
purchase return reduces `21302`. No intermediate correction account is used, or the return is distorted.
</Note>

---

## Trial balance

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 3,620,000 | |
| Customers `11201` (2,300,000 − 2,000,000 − 230,000) | 70,000 | |
| Employee advances `11202` | 30,000 | |
| Inventory `11301` | 820,000 | |
| Suppliers `21101` (2,300,000 − 115,000 − 1,000,000) | | 1,185,000 |
| Output tax `21301` (300,000 − 30,000) | | 270,000 |
| Input tax `21302` (300,000 − 15,000) | 285,000 | |
| Capital `31101` | | 3,000,000 |
| Sales `41101` | | 2,000,000 |
| Sales returns `41103` | 200,000 | |
| Cost of sales `51101` | 1,080,000 | |
| Salaries `52101` | 250,000 | |
| Rent `52201` | 100,000 | |
| **Total** | **6,455,000** | **6,455,000** |

## The VAT return

| Item | Amount (SAR) |
|---|---:|
| Net output (300,000 − 30,000) | 270,000 |
| Net input (300,000 − 15,000) | 285,000 |
| **Net — refundable balance carried forward** | **(15,000)** |

<Warning>
Input tax exceeds output tax, so no tax is paid this period. **Do not post a cash payment**.
The refundable balance carries into the next period and offsets its tax; recording a payment here pays what you do not owe.
</Warning>

## Income statement

| Item | Amount (SAR) |
|---|---:|
| Net sales (2,000,000 − 200,000) | 1,800,000 |
| Cost of sales (1,200,000 − 120,000) | (1,080,000) |
| **Gross profit** | **720,000** |
| Rent + salaries | (350,000) |
| **Net profit** | **370,000** |

## Balance sheet

| Item | Amount (SAR) |
|---|---:|
| Cash 3,620,000 + customers 70,000 + advances 30,000 + inventory 820,000 + refundable input 285,000 | 4,825,000 |
| Suppliers 1,185,000 + output tax due 270,000 | (1,455,000) |
| Capital 3,000,000 + profit 370,000 | (3,370,000) |
| **Difference** | **0** |

## Cash flow

| Item | Amount (SAR) |
|---|---:|
| Opening balance | 3,000,000 |
| Receipts | 2,000,000 |
| Payments (supplier 1,000,000 + rent 100,000 + salaries 250,000 + advance 30,000) | (1,380,000) |
| **Closing balance** | **3,620,000** |

---

## Closing entry `CLS-2026`

| Account | Debit | Credit |
|---|---:|---:|
| Sales `41101` | 2,000,000 | |
| Sales returns `41103` | | 200,000 |
| Cost of sales `51101` | | 1,080,000 |
| Salaries `52101` | | 250,000 |
| Rent `52201` | | 100,000 |
| Retained earnings `32101` | | 370,000 |
| **Total** | **2,000,000** | **2,000,000** |

**Result:** after the close the trial balance is 4,825,000. Note that `21302` (285,000) stays a **current asset** —
the close zeroes revenue and expenses only, not tax balances.

---

## What can go wrong?

<AccordionGroup>
  <Accordion title="The return showed 15,000 due instead of refundable" icon="percent">
    You summed output without subtracting the sales return, or input without adding the purchase return. The return is built
    from the **balances** of `21301` and `21302`, not from the sum of invoice fields.
  </Accordion>

  <Accordion title="The supplier balance showed 2,185,000" icon="truck">
    The payment voucher was not linked to the invoice. The money left the box but the payable did not fall, so the company
    appears both to owe the invoice and to have paid it at the same time.
  </Accordion>

  <Accordion title="The advance appeared as an expense" icon="users">
    The 30,000 advance is an **asset** in `11202` to be recovered from salary later. Recording it as an expense inflates
    expenses and hides the company's claim on the employee, and nothing of it appears on the balance sheet.
  </Accordion>

  <Accordion title="The customer balance is not 70,000" icon="receipt">
    2,300,000 − 2,000,000 − 230,000 = 70,000. A larger figure means a missing collection or return,
    and a negative figure means a collection recorded twice.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Tax settings" icon="percent" href="/en/04-settings/03-vat">
    Defining the tax type, the jurisdiction, and its rate before creating any invoice.
  </Card>
  <Card title="Tax periods" icon="clock-rotate-left" href="/en/06-accounting/07-vat-periods">
    Closing the period, computing the net, and carrying the refundable balance forward.
  </Card>
  <Card title="Default accounts" icon="gear" href="/en/04-settings/06-default-accounts">
    Where the posting engine reads `default_vat_output` and `default_vat_input`.
  </Card>
</CardGroup>

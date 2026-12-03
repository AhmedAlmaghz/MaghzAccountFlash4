---
title: "Example 01 — Al-Amana Trading Store (a complete trading cycle)"
sidebarTitle: "Example 01"
description: "A Yemeni company with no tax: a credit purchase and its payment, cash and credit sales, a collection, a return, a fixed asset and its depreciation, then the close — with a profit of 620,000 YER and a balanced balance sheet."
slug: "en/Examples/01-retail-store"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Example 01 — Al-Amana Trading Store (a complete trading cycle)

![A sales invoice in a retail store](../assets/sales/invoices.png)

<Info>
The foundational example: a full month in a retail store, with no foreign currency and no tax. It proves that **posting is atomic**:
one invoice creates its entry, deducts its stock, and moves the customer receivable in a single instant, and that the balance
sheet equation returns to zero after every step.
</Info>

| Item | Value |
|---|---|
| Base currency | YER |
| Tax jurisdiction | `YE` (zero) |
| Valuation method | Weighted average |

---

## Transaction chain

```mermaid
flowchart LR
    A["Credit purchase 1,500,000"] --> B["11301 Inventory"]
    A --> C["21101 Suppliers"]
    B --> D["Cash sale 2,000,000"]
    B --> E["Credit sale 800,000"]
    D --> F["11101 Cash"]
    E --> G["11201 Customers"]
    G --> H["Collection 500,000"]
    G --> I["Return 100,000"]
    F --> J["Rent and salaries"]
    H --> J
    I --> J
    J --> K["CLS-2026"]
```

## Master data

| Element | Detail |
|---|---|
| Cash box | `CB-MAIN` → `11101` |
| Customers | Walk-in customer, Al-Noor Foundation (credit) |
| Supplier | United Supply Co. |
| Employee | Ahmed Al-Haddad — cashier, base salary 300,000 monthly |
| Products | Sugar 50kg (bag/carton × 20), oil 18L (bottle/carton × 6), tea 450g (box/dozen × 12) |
| Warehouse | Main — Aden |

<Note>
Units are written as "base unit / purchase unit × conversion factor". Stock is always stored in the base unit, and the
conversion factor is frozen on the document the moment it is created, so a later product edit does not affect it.
</Note>

## Opening balance (01-01)

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 5,000,000 | |
| Inventory `11301` | 2,000,000 | |
| Capital `31101` | | 7,000,000 |
| **Total** | **7,000,000** | **7,000,000** |

## Dated transactions

| Date | Document | Transaction | Amount (YER) |
|---|---|---|---:|
| 01-03 | Purchase invoice | Credit from United Supply | 1,500,000 |
| 01-05 | Sales invoice | Cash — cost 1,200,000 | 2,000,000 |
| 01-08 | Sales invoice | Credit to Al-Noor — cost 480,000 | 800,000 |
| 01-12 | Receipt voucher | Partial collection linked to the invoice | 500,000 |
| 01-15 | Payment voucher | Rent in cash | 150,000 |
| 01-20 | Payment voucher | Salaries in cash | 300,000 |
| 01-22 | Sales return | From the Al-Noor invoice — cost 60,000 | 100,000 |
| 01-25 | Payment voucher | Supplier payment, linked | 1,000,000 |
| 01-27 | Fixed asset | Display shelving in cash `FA-0001` | 600,000 |
| 01-31 | Depreciation | One month of 60 months | 10,000 |

## Entry path

<Steps>
  <Step title="Create the cash box, customers, and supplier">
    Box `CB-MAIN`, a walk-in customer, a credit customer "Al-Noor Foundation", and a supplier "United Supply Co.".
  </Step>
  <Step title="Enter products with conversion factors">
    Sugar 50kg at factor 20, oil 18L at factor 6, tea 450g at factor 12 — then post the opening balance.
  </Step>
  <Step title="Post the purchase invoice first">
    The credit purchase of 1,500,000 raises inventory and creates the supplier payable; do not enter a sale before it or the quantity goes negative.
  </Step>
  <Step title="Post the cash and credit invoices">
    Review the cost entry after each posting: it is what separates a posted invoice from a draft.
  </Step>
  <Step title="Record the collection, the return, and the expenses">
    The collection is a receipt voucher linked to the invoice, and the return is a separate document that puts the quantity back and reduces the receivable together.
  </Step>
  <Step title="Capitalize the shelving, then run depreciation">
    The asset sits in `12101`, monthly depreciation sits in `12102` as a credit contra account — then the `CLS-2026` entry.
  </Step>
</Steps>

---

## Posted entries

| Ref | Description | Debit | Credit |
|---|---|---:|---:|
| OPEN | Opening | 7,000,000 | 7,000,000 |
| P-01 | Purchase: `11301` / `21101` | 1,500,000 | 1,500,000 |
| S-01 | Cash sale: `11101` / `41101` | 2,000,000 | 2,000,000 |
| S-01C | Cost: `51101` / `11301` | 1,200,000 | 1,200,000 |
| S-02 | Credit sale: `11201` / `41101` | 800,000 | 800,000 |
| S-02C | Cost: `51101` / `11301` | 480,000 | 480,000 |
| R-01 | Collection: `11101` / `11201` | 500,000 | 500,000 |
| X-01 | Rent: `52201` / `11101` | 150,000 | 150,000 |
| X-02 | Salaries: `52101` / `11101` | 300,000 | 300,000 |
| SR-01 | Return: `41103` / `11201` | 100,000 | 100,000 |
| SR-01C | Cost reversal: `11301` / `51101` | 60,000 | 60,000 |
| V-01 | Supplier payment: `21101` / `11101` | 1,000,000 | 1,000,000 |
| FA-01 | Capitalize shelving: `12101` / `11101` | 600,000 | 600,000 |
| FA-02 | Depreciation: `52601` / `12102` | 10,000 | 10,000 |

<Note>
Every posted invoice produces **two entries**: the sale entry and the cost entry. The first moves revenue and the receivable,
the second takes stock out to `51101`. An unposted draft produces neither.
</Note>

### Stock movement at cost

| Movement | Effect on `11301` |
|---|---:|
| Opening | +2,000,000 |
| P-01 purchase | +1,500,000 |
| S-01C cost of sale | (1,200,000) |
| S-02C cost of sale | (480,000) |
| SR-01C cost reversal on return | +60,000 |
| **Balance** | **1,880,000** |

---

## Trial balance

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 5,450,000 | |
| Customers `11201` (800,000 − 500,000 − 100,000) | 200,000 | |
| Inventory `11301` | 1,880,000 | |
| Assets at cost `12101` | 600,000 | |
| Accumulated depreciation `12102` | | 10,000 |
| Suppliers `21101` (1,500,000 − 1,000,000) | | 500,000 |
| Capital `31101` | | 7,000,000 |
| Sales `41101` | | 2,800,000 |
| Sales returns `41103` | 100,000 | |
| Cost of sales `51101` | 1,620,000 | |
| Salaries `52101` | 300,000 | |
| Rent `52201` | 150,000 | |
| Depreciation `52601` | 10,000 | |
| **Total** | **10,310,000** | **10,310,000** |

The accumulated account appears **as a separate credit** from the asset account: `12101` keeps the historical cost 600,000,
and `12102` carries accumulated depreciation 10,000, so the net 590,000 is what appears on the balance sheet.

## Income statement

| Item | Amount (YER) |
|---|---:|
| Net sales (2,800,000 − 100,000) | 2,700,000 |
| Cost of sales | (1,620,000) |
| **Gross profit** | **1,080,000** |
| Salaries 300,000 + rent 150,000 + depreciation 10,000 | (460,000) |
| **Net profit** | **620,000** |

## Balance sheet

| Item | Amount (YER) |
|---|---:|
| Cash 5,450,000 + customers 200,000 + inventory 1,880,000 + net shelving 590,000 | 8,120,000 |
| Suppliers | (500,000) |
| Capital 7,000,000 + profit 620,000 | (7,620,000) |
| **Difference** | **0** |

## Cash flow

| Item | Amount (YER) |
|---|---:|
| Opening balance | 5,000,000 |
| Operating: receipts 2,500,000 − payments 1,450,000 | 1,050,000 |
| Investing: purchase of shelving | (600,000) |
| **Closing balance** | **5,450,000** |

<Warning>
Buying the shelving is an **investing** flow, not operating. Mixing the two makes the store look more operationally active
than it is, and hides that 600,000 of cash went into a long-term asset.
</Warning>

---

## Closing entry `CLS-2026`

| Account | Debit | Credit |
|---|---:|---:|
| Sales `41101` | 2,800,000 | |
| Sales returns `41103` | | 100,000 |
| Cost of sales `51101` | | 1,620,000 |
| Salaries `52101` | | 300,000 |
| Rent `52201` | | 150,000 |
| Depreciation `52601` | | 10,000 |
| Retained earnings `32101` | | 620,000 |
| **Total** | **2,800,000** | **2,800,000** |

**Result:** after the close the trial balance is 8,130,000. Debit: cash 5,450,000 + customers 200,000 +
inventory 1,880,000 + shelving 600,000. Credit: accumulated depreciation 10,000 + suppliers 500,000 +
capital 7,000,000 + retained earnings 620,000. Every income account is zero.

---

## What can go wrong?

<AccordionGroup>
  <Accordion title="Net shelving showed 600,000 instead of 590,000" icon="building">
    You forgot to run the monthly depreciation entry. Depreciation is not deducted from the asset account directly; it is
    posted to `12102` as a credit contra account, so `12101` stays 600,000 and the net 590,000 shows in the statement.
  </Accordion>

  <Accordion title="The supplier balance showed 1,500,000" icon="truck">
    The payment voucher was not linked to the purchase invoice. The money left in cash but the payable was not closed, so the
    supplier stays credited by the invoice and paid in cash at once. Link the voucher to the invoice when you create it.
  </Accordion>

  <Accordion title="The customer balance is not 200,000" icon="users">
    The equation is 800,000 − 500,000 − 100,000 = 200,000. Any other figure means a missing collection or an
    unposted return. Check the receipt voucher first, then the return.
  </Accordion>

  <Accordion title="The most common error: a collection recorded as an invoice" icon="triangle-exclamation">
    Entering the collection as a sales invoice inflates revenue by 500,000 and leaves the customer owing for no reason.
    A collection is a receipt voucher that closes an existing receivable, not a new sale event.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Example 02 — Import and FX" icon="coins" href="/en/Examples/02-import-fx">
    The next step: the same cycle in a foreign currency with realized and unrealized exchange differences.
  </Card>
  <Card title="Sales invoices" icon="receipt" href="/en/08-sales/02-invoices">
    The screen that produces the sale entry and the cost entry together at posting.
  </Card>
  <Card title="Trial balance and statements" icon="chart-line" href="/en/06-accounting/04-financial-reports">
    How to read the closing statements you built here, line by line.
  </Card>
</CardGroup>

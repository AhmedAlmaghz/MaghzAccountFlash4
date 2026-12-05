---
title: "Example 06 — Al-Shifa Pharmacy (FIFO, a return, shrinkage, and payment)"
sidebarTitle: "Example 06"
description: "Two purchase layers at different prices, two sales that consume the oldest first, a return at the frozen cost, stock shrinkage, and a supplier payment — with closing inventory of 25 units × 1,200 = 30,000 matching the layers exactly."
slug: "en/Examples/06-pharmacy-fifo"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Example 06 — Al-Shifa Pharmacy (FIFO, a return, shrinkage, and payment)

![Stock movements and the item ledger](../assets/inventory/transactions.png)

<Info>
The example that makes FIFO tangible: every sale consumes the **oldest layer** at its own price, and a return comes back at the price of
**the layer it left**, not the first purchase price. If closing inventory equals the sum of remaining layers,
you applied the method correctly; if it differs, the error is in a layer, not in a number.
</Info>

| Item | Value |
|---|---|
| Base currency | YER |
| Tax jurisdiction | `YE` |
| Valuation method | `fifo` |

---

## Layer movement

```mermaid
flowchart LR
    P1["Purchase 100 × 1,000, layer 1"] --> L1["Balance 100"]
    P2["Purchase 100 × 1,200, layer 2"] --> L2["Balance 100"]
    L1 --> S1["Sale 150"]
    L2 --> S1
    S1 --> C1["Cost 100×1,000 + 50×1,200 = 160,000"]
    C1 --> SR["Return 20 at 1,200 back to layer 2"]
    SR --> S2["Sale 40 × 1,200 = 48,000"]
    S2 --> ADJ["Shrinkage 5 × 1,200 = 6,000"]
    ADJ --> FIN["Remaining 25 × 1,200 = 30,000"]
```

## Master data

| Element | Detail |
|---|---|
| Cash box | `CB-PHARM` → `11101` |
| Supplier | United Pharmaceutical Co. (credit) |
| Employee | Dr. Mona — pharmacist |
| Product | Test strips: box (base) / carton × 50 — barcode 625600600001 |
| Warehouse | Pharmacy — Aden |

## Opening balance (01-01)

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 3,000,000 | |
| Capital `31101` | | 3,000,000 |

## Dated transactions

| Date | Document | Transaction | Amount (YER) |
|---|---|---|---:|
| 01-04 | Purchase invoice | 100 boxes × 1,000 on credit — layer 1 | 100,000 |
| 01-07 | Purchase invoice | 100 boxes × 1,200 on credit — layer 2 | 120,000 |
| 01-10 | Sales invoice | Cash, 150 × 2,000 | 300,000 |
| 01-14 | Sales return | 20 boxes for cash — from layer 2 | 40,000 |
| 01-18 | Sales invoice | Cash, 40 × 2,000 — from layer 2 | 80,000 |
| 01-22 | Stock count adjustment | Shortage of 5 × 1,200, approved and posted | 6,000 |
| 01-25 | Payment voucher | Supplier payment linked to the first invoice | 150,000 |

## Entry path

<Steps>
  <Step title="Set the valuation method to FIFO">
    `fifo` on the product card or in the inventory settings, then post the 3,000,000 opening balance in cash.
  </Step>
  <Step title="Enter the two purchase layers">
    P-01 with a hundred boxes at 1,000, then P-02 with a hundred at 1,200. Each invoice creates an independent layer at its price.
  </Step>
  <Step title="Sell 150 boxes">
    Consumption from the first layer in full, then 50 from the second — a cost of 160,000 in S-01C.
  </Step>
  <Step title="Return 20 boxes">
    The return comes back at the price of the layer the item left (1,200) in SR-01C, not the first purchase price.
  </Step>
  <Step title="Sell 40, then approve the shortage">
    Sell at the layer price, then a stock count adjustment reducing 5 units to `52901` as an expense.
  </Step>
  <Step title="Match, then close">
    25 × 1,200 = 30,000 must equal the `11301` balance exactly before `CLS-2026`.
  </Step>
</Steps>

---

## Posted entries

| Ref | Description | Debit | Credit |
|---|---|---:|---:|
| OPEN | Opening | 3,000,000 | 3,000,000 |
| P-01 | Purchase: `11301` / `21101` | 100,000 | 100,000 |
| P-02 | Purchase: `11301` / `21101` | 120,000 | 120,000 |
| S-01 | Sale: `11101` / `41101` | 300,000 | 300,000 |
| S-01C | FIFO cost: 100×1,000 + 50×1,200 | 160,000 | 160,000 |
| SR-01 | Return: `41103` / `11101` | 40,000 | 40,000 |
| SR-01C | Cost reversal: `11301` / `51101` (20 × 1,200) | 24,000 | 24,000 |
| S-02 | Sale: `11101` / `41101` | 80,000 | 80,000 |
| S-02C | Cost: `51101` / `11301` (40 × 1,200) | 48,000 | 48,000 |
| ADJ-01 | Shrinkage: `52901` / `11301` (5 × 1,200) | 6,000 | 6,000 |
| V-01 | Supplier payment: `21101` / `11101` | 150,000 | 150,000 |

<Note>
The first sale costs 160,000: the first layer 100 × 1,000 = 100,000, then 50 from the second layer at
50 × 1,200 = 60,000. Consuming the whole quantity from one layer would give 150,000 or 180,000 — both wrong.
And the return goes back to **the last layer the item left**, not the first layer.
</Note>

---

## Layer reconciliation

| Layer | Unit price | Movement | Remaining |
|---|---:|---|---:|
| Layer 1 | 1,000 | 100 − 100 | 0 |
| Layer 2 | 1,200 | 100 − 50 + 20 − 40 − 5 | 25 boxes |

| Step | Description | Quantity | Balance |
|---|---|---:|---:|
| P-02 | Purchase layer 2 | +100 | 100 |
| S-01 | Partial consumption | (50) | 50 |
| SR-01 | Return back into the layer | +20 | 70 |
| S-02 | Consumption | (40) | 30 |
| ADJ-01 | Approved shortage | (5) | 25 |

**Value:** 25 × 1,200 = **30,000**, matching the `11301` balance exactly.

## Trial balance

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` (3,000,000 + 300,000 − 40,000 + 80,000 − 150,000) | 3,190,000 | |
| Inventory `11301` (100,000 + 120,000 − 160,000 + 24,000 − 48,000 − 6,000) | 30,000 | |
| Suppliers `21101` (220,000 − 150,000) | | 70,000 |
| Capital `31101` | | 3,000,000 |
| Sales `41101` (300,000 + 80,000) | | 380,000 |
| Sales returns `41103` | 40,000 | |
| Cost of sales `51101` (160,000 − 24,000 + 48,000) | 184,000 | |
| Inventory shrinkage `52901` | 6,000 | |
| **Total** | **3,450,000** | **3,450,000** |

## Income statement

| Item | Amount (YER) |
|---|---:|
| Net sales (380,000 − 40,000) | 340,000 |
| Cost of sales (160,000 − 24,000 + 48,000) | (184,000) |
| **Gross profit** | **156,000** |
| Stock shrinkage | (6,000) |
| **Net profit** | **150,000** |

## Balance sheet

| Item | Amount (YER) |
|---|---:|
| Cash 3,190,000 + inventory 30,000 | 3,220,000 |
| Suppliers | (70,000) |
| Capital 3,000,000 + profit 150,000 | (3,150,000) |
| **Difference** | **0** |

## Cash flow

| Item | Amount (YER) |
|---|---:|
| Opening balance | 3,000,000 |
| Receipts (300,000 + 80,000) | 380,000 |
| Payments (return refund 40,000 + supplier 150,000) | (190,000) |
| **Closing balance** | **3,190,000** |

---

## Closing entry `CLS-2026`

| Account | Debit | Credit |
|---|---:|---:|
| Sales `41101` | 380,000 | |
| Sales returns `41103` | | 40,000 |
| Cost of sales `51101` | | 184,000 |
| Inventory shrinkage `52901` | | 6,000 |
| Retained earnings `32101` | | 150,000 |
| **Total** | **380,000** | **380,000** |

**Result:** after the close the trial balance is 3,220,000. Inventory 30,000 = 25 boxes × 1,200, matching exactly
the sum of the remaining layers.

---

## What can go wrong?

<AccordionGroup>
  <Accordion title="Inventory is not 30,000" icon="warehouse">
    A quantity was consumed from the wrong layer, or the return came back at a price other than its own. Check the item movement
    ledger: every line must name the layer it left, and the balance = the sum of quantities × their layer prices.
  </Accordion>

  <Accordion title="Suppliers showed 220,000" icon="truck">
    The voucher left the cash box but was not linked to the invoice. The total balance of 70,000 is correct in sum only;
    its distribution across invoices is wrong if the payment is not linked to its invoice.
  </Accordion>

  <Accordion title="The return cost was recorded at 1,000" icon="arrows-rotate">
    A return comes back at the price of the layer the item left (1,200), not the first purchase price. Using 1,000
    understates inventory by 4,000 at once and produces an unexplained difference in the layer reconciliation.
  </Accordion>

  <Accordion title="The shortage was deducted from sales" icon="triangle-exclamation">
    Shrinkage in `52901` is an **expense**, not a revenue reduction. Mixing them inflates the gross profit and hides the real loss,
    making the sales margin look better than it is.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Inventory valuation" icon="calculator" href="/en/07-inventory/04-valuation">
    The difference between weighted average, FIFO, and standard, and when each is chosen.
  </Card>
  <Card title="Stock adjustments" icon="arrows-rotate" href="/en/07-inventory/03-adjustments">
    How count differences are posted in the right direction and their effect on cost.
  </Card>
  <Card title="Sales returns" icon="receipt" href="/en/08-sales/04-sales-returns">
    The screen that returns the quantity to inventory at the original layer price.
  </Card>
</CardGroup>

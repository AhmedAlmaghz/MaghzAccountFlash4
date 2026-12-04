---
title: "Example 04 — Al-Noor Juice Factory (a work order and production cost)"
sidebarTitle: "Example 04"
description: "The full manufacturing cycle: buying materials, issuing them to a work order, capitalizing labour, completing into finished goods, then selling — with WIP and labour vanishing after completion and a profit of 140,000 YER."
slug: "en/Examples/04-manufacturing"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Example 04 — Al-Noor Juice Factory (a work order and production cost)

![Defining materials and finished goods](../assets/inventory/products.png)

<Info>
The whole of manufacturing is one question: **where does the cost sit between issuing and completion?** The answer is two temporary accounts —
`11302` for issued materials and `53101` for labour — which dissolve into the finished-goods cost at the moment of completion.
If either still carries a balance after completion, the work order was not really closed.
</Info>

| Item | Value |
|---|---|
| Base currency | YER |
| Tax jurisdiction | `YE` |
| Valuation method | Weighted average |

---

## Manufacturing chain

```mermaid
flowchart LR
    A["Buy materials 500,000"] --> B["11301 Materials inventory"]
    B --> C["Issue to WO-0001"]
    C --> D["11302 WIP 400,000"]
    E["Labour in cash 100,000"] --> F["53101 Production labour"]
    D --> G{"Complete the order"}
    F --> G
    G --> H["11303 Finished goods 500,000"]
    H --> I["Sale 700,000, cost 300,000"]
    I --> J["11302 and 53101 = zero"]
    J --> K["CLS-2026"]
```

## Master data

| Element | Detail |
|---|---|
| Cash box | `CB-FACT` → `11101` |
| Customer | Al-Tawfir Markets (credit) |
| Suppliers | Materials supplier + spare-parts supplier |
| Employee | Hassan Mushref — production supervisor |
| Products | Mango concentrate (RAW, kg/sack × 25), sugar (RAW, kg/sack × 50), empty bottles (RAW, unit/carton × 100), mango juice 1L (FG, bottle/carton × 12) |
| Warehouses | Materials warehouse, finished-goods warehouse |

**Bill of materials `BOM-01`** — mango juice, batch = 10 bottles:

| Material | Quantity per batch |
|---|---|
| Mango concentrate | 5 kg |
| Sugar | 2 kg |
| Empty bottles | 10 units |

<Note>
Work order `WO-0001` consumes 3 batches, that is 30 finished bottles. The 400,000 material issue is the cost of those
three batches out of inventory, posted to `11302` (WIP) rather than straight to expense.
</Note>

## Opening balance (01-01)

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 4,000,000 | |
| Inventory (materials) `11301` | 1,000,000 | |
| Capital `31101` | | 5,000,000 |

## Dated transactions

| Date | Document | Transaction | Amount (YER) |
|---|---|---|---:|
| 01-04 | Purchase invoice | Materials on credit | 500,000 |
| 01-06 | Start work order | `WO-0001` — 3 batches, materials issued | 400,000 |
| 01-08 | Payment voucher | Production labour in cash `53101` | 100,000 |
| 01-10 | Complete order | Finished goods delivered to the finished-goods warehouse | 500,000 |
| 01-12 | Sales invoice | Cash sale of finished goods — cost 300,000 | 700,000 |
| 01-15 | Purchase return | Damaged materials | 50,000 |
| 01-18 | Payment voucher | Supplier payment, linked | 300,000 |
| 01-20 | Payment voucher | Administrative salaries | 200,000 |
| 01-22 | Payment voucher | Spare parts in cash `52301` | 60,000 |

## Entry path

<Steps>
  <Step title="Define materials, finished goods, and the BOM">
    Materials of type `RAW` and finished goods of type `FG`, then `BOM-01` with per-batch quantities (10 bottles).
  </Step>
  <Step title="Post the material purchase">
    500,000 to `11301`, with the payable to the supplier. Confirm the balance is sufficient before starting the order.
  </Step>
  <Step title="Start work order WO-0001">
    Issue 400,000 of materials into `11302` (WIP) for three batches. The issue leaves inventory and never touches expense.
  </Step>
  <Step title="Record production labour">
    100,000 in cash to `53101` — a temporary production account, not `52101` administrative salaries.
  </Step>
  <Step title="Complete the order with the W-DONE entry">
    `11303` debited 500,000 against `11302` 400,000 and `53101` 100,000. After the entry both accounts are zero.
  </Step>
  <Step title="Sell the finished goods and close">
    Cost is frozen at completion; the sale consumes from `11303` at the frozen cost, then `CLS-2026`.
  </Step>
</Steps>

---

## Posted entries

| Ref | Description | Debit | Credit |
|---|---|---:|---:|
| OPEN | Opening | 5,000,000 | 5,000,000 |
| P-01 | Materials: `11301` / `21101` | 500,000 | 500,000 |
| W-START | Issue: `11302` / `11301` | 400,000 | 400,000 |
| W-LAB | Labour: `53101` / `11101` | 100,000 | 100,000 |
| W-DONE | Completion: `11303` / `11302` 400,000 + `53101` 100,000 | 500,000 | 500,000 |
| S-01 | Sale of finished goods: `11101` / `41101` | 700,000 | 700,000 |
| S-01C | Cost: `51101` / `11303` | 300,000 | 300,000 |
| PR-01 | Material return: `21101` / `11301` | 50,000 | 50,000 |
| V-01 | Supplier payment: `21101` / `11101` | 300,000 | 300,000 |
| X-01 | Salaries: `52101` / `11101` | 200,000 | 200,000 |
| X-02 | Spare parts: `52301` / `11101` | 60,000 | 60,000 |

<Note>
`W-DONE` is the heart of the example: it gathers 400,000 from WIP and 100,000 from labour into 500,000 of finished goods.
Had labour been expensed directly instead of `53101`, WIP would have been undercosted and labour would show in the
income statement before the sale.
</Note>

### The cost path across three balances

| Account | Total debit | Total credit | Balance after completion |
|---|---:|---:|---:|
| `11302` WIP | 400,000 | 400,000 | 0 |
| `53101` Production labour | 100,000 | 100,000 | 0 |
| `11303` Finished goods | 500,000 | 300,000 | 200,000 |

---

## Trial balance

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` (4,000,000 − 100,000 + 700,000 − 300,000 − 200,000 − 60,000) | 4,040,000 | |
| Materials inventory `11301` (1,000,000 + 500,000 − 400,000 − 50,000) | 1,050,000 | |
| Finished-goods inventory `11303` (500,000 − 300,000) | 200,000 | |
| Suppliers `21101` (500,000 − 50,000 − 300,000) | | 150,000 |
| Capital `31101` | | 5,000,000 |
| Sales `41101` | | 700,000 |
| Cost of sales `51101` | 300,000 | |
| Salaries `52101` | 200,000 | |
| Spare parts `52301` | 60,000 | |
| **Total** | **5,850,000** | **5,850,000** |

`11302` and `53101` are absent because they are zero — they dissolved into the finished-goods cost.

## Income statement

| Item | Amount (YER) |
|---|---:|
| Sales | 700,000 |
| Cost of sales | (300,000) |
| **Gross profit** | **400,000** |
| Salaries 200,000 + spare parts 60,000 | (260,000) |
| **Net profit** | **140,000** |

## Balance sheet

| Item | Amount (YER) |
|---|---:|
| Cash 4,040,000 + materials 1,050,000 + finished goods 200,000 | 5,290,000 |
| Suppliers | (150,000) |
| Capital 5,000,000 + profit 140,000 | (5,140,000) |
| **Difference** | **0** |

## Cash flow

| Item | Amount (YER) |
|---|---:|
| Opening balance | 4,000,000 |
| Receipts | 700,000 |
| Payments (labour 100,000 + supplier 300,000 + salaries 200,000 + parts 60,000) | (660,000) |
| **Closing balance** | **4,040,000** |

---

## Closing entry `CLS-2026`

| Account | Debit | Credit |
|---|---:|---:|
| Sales `41101` | 700,000 | |
| Cost of sales `51101` | | 300,000 |
| Salaries `52101` | | 200,000 |
| Spare parts `52301` | | 60,000 |
| Retained earnings `32101` | | 140,000 |
| **Total** | **700,000** | **700,000** |

**Result:** after the close the trial balance is 5,290,000 and income accounts are zero. The finished-goods inventory
of 200,000 represents 12 bottles of the 30 produced at a cost of 500,000: selling 18 bottles consumes
18/30 × 500,000 = 300,000, and 12/30 × 500,000 = 200,000 remains. The proportions hold exactly, with no rounding.

---

## What can go wrong?

<AccordionGroup>
  <Accordion title="WIP 11302 showed 400,000 after completion" icon="industry">
    The order was not completed, or was completed without the `W-DONE` entry. WIP is a temporary balance that must return
    to zero at completion; leaving it means the cost never moved into finished goods.
  </Accordion>

  <Accordion title="53101 production labour showed as a debit" icon="calculator">
    Labour was expensed directly instead of being capitalized into a temporary production account. The cash payment goes to
    `53101` and then into the finished-goods cost in `W-DONE`, not to `52101` (administrative salaries).
  </Accordion>

  <Accordion title="Suppliers are not 150,000" icon="truck">
    500,000 − 50,000 − 300,000 = 150,000. Any other figure means a missing return or payment, or
    a return posted with no effect on the supplier payable.
  </Accordion>

  <Accordion title="The finished-goods cost changed after completion" icon="box">
    The finished-goods cost is frozen the moment the order completes and is not revalued against a later average. Revaluing
    breaks the inventory-to-cost match and makes the gross profit on the sale unexplainable.
  </Accordion>

  <Accordion title="Starting an order with insufficient stock" icon="triangle-exclamation">
    The issue gate rejects the order with a detailed shortage message and never creates a negative balance. Better: confirm
    the material balance before starting the order, not after.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Manufacturing" icon="industry" href="/en/11-manufacturing/index">
    Bills of materials, work orders, and execution stages from start to completion.
  </Card>
  <Card title="Inventory valuation" icon="calculator" href="/en/07-inventory/04-valuation">
    How the unit cost is computed and frozen at completion.
  </Card>
  <Card title="Example 06 — Pharmacy FIFO" icon="warehouse" href="/en/Examples/06-pharmacy-fifo">
    Cost by purchase layer rather than weighted average, and its effect on a return.
  </Card>
</CardGroup>

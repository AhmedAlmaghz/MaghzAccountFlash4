---
title: "Inventory Valuation Methods — Weighted Average, FIFO, and Standard Cost"
sidebarTitle: "Inventory Valuation Methods"
description: "Three valuation methods the company chooses once, and the effect of each on cost of goods sold, cost layers, and price variance — with a numeric example for each."
slug: "en/07-inventory/04-valuation"
group: "Inventory"
language: "en"
created: 2026-09-20
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Inventory Valuation Methods — Weighted Average, FIFO, and Standard Cost

<Info>
The valuation method decides **two numbers** that appear in your financial statements: the inventory value on
the balance sheet, and the cost of goods sold on the income statement. Changing it changes your margin
without selling anything different. So it is chosen once at setup, and each method's effect is documented
here before the choice — not after.
</Info>

- **Location:** Settings ← Company ← Inventory policies card, key `inventory.valuation_method`
- **Accepted values:** `moving_average` (default) / `fifo` / `standard`
- **Standard cost:** entered on the item card, field `standard_cost`
- **Permissions:** `inventory.view` to view, `inventory.edit` to change the method, `settings.edit` for the company policy

![Stock valuation screen](../assets/inventory/stock.png)

---

## The three methods in one table

| Method | Key | How cost is calculated | Right for you if |
|---|---|---|---|
| **Weighted average** | `moving_average` | Every purchase blends the average: `(old value + purchase value) ÷ (old quantity + purchase quantity)` | You buy at fluctuating prices without tracking batches |
| **First in, first out** | `fifo` | Every receipt opens a **layer** in `inventory_layers` with its date and cost; issues consume the oldest first | You sell goods with an expiry date or batches at distinct prices |
| **Standard cost** | `standard` | Cost is always the `standard_cost` frozen on the card; the difference from actual goes to purchase price variance `51901` | You work to fixed budget standards and need explicit isolation of deviation |

```mermaid
flowchart LR
    A["Goods receipt · 100 × 1,000"] --> B{"Valuation method"}
    B -->|moving_average| C["Blend the average · one cost for the items"]
    B -->|fifo| D["New layer · 100 @ 1,000"]
    B -->|standard| E["Inventory at standard · difference → 51901"]
    C --> F["Issue at a single average"]
    D --> G["Issue oldest first"]
    E --> H["Always issue at standard"]
```

![Stock valuation — quantity, unit cost, and value per item at a date](../assets/reports/stock-valuation.png)

---

## Affected accounts

| Account | Role |
|---|---|
| Inventory `11301` | Inventory value at the chosen cost |
| Cost of goods sold `51101` | Frozen on the invoice line (`unit_cost`) at posting |
| Purchase price variance `51901` | Receives the gap between actual and standard (`standard` method only) |
| Inventory shortage `52901` | The shortage expense in stock adjustments |
| Inventory surplus `41901` | The surplus income in stock adjustments |

<Note>
Cost of sales is not inferred from the current cost price on the card. Posting reads the method, computes the
cost at that moment, and fixes it on the invoice line. Changing the cost price after posting does not reprice
what came before — this is what makes periods comparable.
</Note>

---

## Example one — weighted average

Item "Sugar 50kg" with no balance, method `moving_average`:

<Steps>
  <Step title="First purchase">
    100 units × 1,000 = 100,000. Average = `100,000 ÷ 100` = **1,000**.
  </Step>
  <Step title="Second purchase">
    100 units × 1,200 = 120,000. New average = `(100,000 + 120,000) ÷ 200` = **1,100**.
  </Step>
  <Step title="Sale">
    150 units × 1,100 = **165,000** cost of goods sold. 50 units remain at an average of 1,100.
  </Step>
  <Step title="The entry">
    Debit cost of sales `51101` 165,000 / credit inventory `11301` 165,000.
  </Step>
</Steps>

| Movement | Quantity | Unit price | Inventory value | Average |
|---|---:|---:|---:|---:|
| First purchase | 100 | 1,000 | 100,000 | 1,000 |
| Second purchase | 100 | 1,200 | 220,000 | 1,100 |
| Sale | (150) | 1,100 | 55,000 | 1,100 |

<Warning>
Weighted average hides differences between batches: a cheap item bought long ago lowers the cost of selling an
expensive item bought recently. If your prices swing hard or you need to trace a specific batch, the average
gives you unreal profit in some periods and a loss in others.
</Warning>

---

## Example two — FIFO with layers

The same item, method `fifo`:

| Step | Movement | Layers after the movement |
|---|---|---|
| 1 | Purchase 100 × 1,000 | Layer 1: 100 @ 1,000 |
| 2 | Purchase 100 × 1,200 | Layer 1: 100 @ 1,000 + layer 2: 100 @ 1,200 |
| 3 | Sale of 150 | Layer 1 is fully consumed (100 × 1,000), and 50 from layer 2 (50 × 1,200) |
| 4 | Balance | Layer 2 only: **50 @ 1,200 = 60,000** |

Cost of goods sold = `100,000 + 60,000` = **160,000** YER:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Cost of goods sold `51101` | 160,000 | |
| Inventory `11301` | | 160,000 |

### Returns under FIFO

Returning 20 units from the same invoice **restores the layer at its original frozen cost** (`unit_cost`) —
not at an average and not at an estimated ratio. That is the practical difference between FIFO and average on
returns: the first preserves the cost history, the second dissolves it into a single number.

<Note>
Layers are opened even outside FIFO. The reason: a future switch to FIFO stays accurate without historical
reconstruction. Prior balances remain as posted, and layers are built from current balances at the switch.
</Note>

---

## Example three — standard cost

The item's standard cost is 1,000, and you bought 100 units × 1,100 = 110,000:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Inventory `11301` (100 × standard 1,000) | 100,000 | |
| Purchase price variance `51901` | 10,000 | |
| Accounts payable | | 110,000 |

The 10,000 gap appears **explicitly** in `51901` — it is not buried in the inventory value. That is the essence
of the method: inventory stays at your standard, and the deviation is measured and managed as a separate line.

| Question | Answer under `standard` |
|---|---|
| What is my inventory worth? | Quantity × `standard_cost` — a fixed, understood number |
| Why is cost of sales constant? | Because it is calculated at standard, not actual |
| Where did the price difference go? | Account `51901` — review its balance monthly |
| An item with no `standard_cost`? | It falls back automatically to the cost price (`cost_price`) |

<Warning>
If `51901` keeps growing, your standards are stale — not your purchasing. Review `standard_cost` periodically;
an accumulating variance account that nobody reads or explains is worse than not having one.
</Warning>

---

## Quick read: which method should you choose?

| Question | Weighted average | FIFO | Standard |
|---|---|---|---|
| Do I need to trace a specific batch? | No | **Yes** | No |
| Are price swings large? | Hides them in an average | Reflects them in order | Isolates them in `51901` |
| Do I need a monthly variance report? | No | No | **Yes** |
| What is the heaviest input burden? | The lightest | Requires receipt discipline | Requires updating standards |

<AccordionGroup>
  <Accordion title="Can I run FIFO for one item and average for another?" icon="columns">
    No. The method is a **company-level** setting via the key `inventory.valuation_method`. Two items with two
    methods mean a valuation report that cannot be aggregated — which is why it is not allowed.
  </Accordion>
  <Accordion title="What happens to layers when switching from average to FIFO?" icon="arrows-rotate">
    Opening layers are built from current balances at the cost prevailing at the moment of the switch. Review
    balances before switching: a negative balance or a row with no cost produces an incorrect layer that cannot
    be corrected retroactively.
  </Accordion>
  <Accordion title="Why does cost of sales never change under standard?" icon="calculator">
    Because it is computed at the frozen `standard_cost`. The real change in cost appears in `51901`, not in cost
    of sales — that is the purpose: isolate the deviation so it can be measured.
  </Accordion>
  <Accordion title="Does the valuation method affect quantity?" icon="box">
    No. Quantity is determined by movements (invoices, returns, transfers, adjustments). Valuation determines its
    **value** only. A quantity difference is a counting problem, and a value difference is a valuation problem —
    do not mix them.
  </Accordion>
</AccordionGroup>

---

## Changing the method — from today only

| Rule | Detail |
|---|---|
| **No historical recalculation** | Prior balances remain as posted; the change applies to new documents |
| **Build layers when switching to FIFO** | The system builds opening layers from your current balances — review them after the switch |
| **Document before changing** | Record the old method and the change date; the comparative report is meaningless without it |
| **One method per company** | Two items cannot be valued with two different methods in the same company |

---

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| Zero cost of sales for a sold item | A line for a non-stock item, or `standard` with no `standard_cost` and a zero average | Enter the standard cost, or verify the item is a stock item |
| An illusory 100% profit margin | Sales posted before the purchase cost was entered | Enter purchase invoices first — cost is frozen at the moment of the sales posting |
| Negative FIFO layers | An issue exceeded availability under a policy that allows negatives | Check `policy.allow_negative_sale` and the audit log |
| Inventory value does not match the balances screen | The balances screen reads `cost_price`, while valuation reads the method | Rely on the stock valuation report for the accounting value |
| An adjustment entry at a strange value | A wrong unit cost on the adjustment line | The adjustment is valued at the line cost; correct with a new adjustment |

---

## Tips

- **Choose once and commit.** Frequent switching makes period comparison impossible and consumes review time.
- **Before switching to FIFO**, review your current balances: layers are built from them, and any negative balance ruins the build.
- **Watch `51901` monthly** under the standard method; the accumulated balance is your indicator of stale standards.
- **Do not confuse valuation with counting.** An adjustment corrects the quantity, and valuation prices it — two separate steps.
- **Keep the valuation report for every financial period** — it is the basis for any later discussion with the auditor.

---

<CardGroup cols={2}>
  <Card title="Products" icon="box" href="/en/07-inventory/01-products">
    The cost price and standard cost that every method reads.
  </Card>
  <Card title="Warehouses and stock" icon="warehouse" href="/en/07-inventory/02-warehouses-stock">
    The balances that get priced, and the movements the layers are built from.
  </Card>
  <Card title="Stock adjustments" icon="arrows-rotate" href="/en/07-inventory/03-adjustments">
    How count differences are valued and how FIFO layers move on adjustment.
  </Card>
  <Card title="Default accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    `default_price_variance` and `default_inventory`, which the valuation engine reads.
  </Card>
</CardGroup>

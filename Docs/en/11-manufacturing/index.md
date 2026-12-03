---
title: "Manufacturing — From Bill of Materials to Finished Goods"
sidebarTitle: "Manufacturing"
description: "The full manufacturing cycle: a BOM defines the materials, a work order issues and consumes them and delivers the finished product, and cost accumulates under moving weighted average with planned-versus-actual variance reports."
slug: "en/11-manufacturing/index"
group: "Manufacturing"
language: "en"
created: 2026-09-12
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Manufacturing — From Bill of Materials to Finished Goods

![Manufacturing hub](../assets/manufacturing/hub.png)

<Info>
The manufacturing module turns raw materials into finished goods across three connected screens: the bill
of materials (BOM), work orders, and the cost and variance reports. Every operational step has a matching
journal entry and stock movement — no manual accounting entry, and no cost computed outside the system.
</Info>

- **Routes:** `/manufacturing` · `/manufacturing/bom` · `/manufacturing/work-orders` · `/manufacturing/cost-report` · `/manufacturing/variance-report`
- **Permissions:** `manufacturing.view`, `.create`, `.edit`, `.post`, `.delete`, `.own` — plus `reports.view` and `reports.export`
- **Numbering:** work orders are automatically `WO-0001`, and the lot number is `YYYYMMDD-NNN` if left blank

---

## The whole picture

How the three documents relate, and where cost comes from:

```mermaid
flowchart LR
    A["BOM: materials and quantities · output quantity per batch"] --> B["Work order · quantity = number of batches"]
    B -->|"Start"| C["Issue materials · debit WIP / credit raw material stock"]
    C -->|"Complete"| D["Actual consumption and production costs · plus finished goods delivery"]
    D --> E["Unit cost · = total ÷ produced quantity"]
    E --> F["Merged under moving weighted average · IAS 2"]
    D --> G["Cost report"]
    B --> H["Variance report · planned versus actual"]
```

The decisive arrow is **completion**: only then does WIP become finished goods, and only then is the new
cost merged into the product cost under the moving weighted average. Until that point, the value of issued
materials stays parked in account `11302`.

---

## Permissions and roles

| Role | Access |
|---|---|
| `super_admin` / `admin` | Everything |
| `manager` | All screens and reports |
| `accountant` | View and reports, to review the entries |
| `viewer` | View only |

<Note>
Start, complete, and cancel are all state operations requiring `manufacturing.edit` or `.post`. View alone
does not let you move an order — deliberate, because moving an order's state moves stock and entries.
</Note>

---

## Bill of materials (BOM)

![BOM screen](../assets/manufacturing/bom.png)

**Purpose:** define the "manufacturing recipe" — which materials, and how much of each, go into one batch
of the product.

### Header fields

| Field | Description | Required |
|---|---|---|
| Product | The finished product the recipe produces | Yes |
| Version | The recipe label (`v1`, `v2`) — **multiple versions are allowed, and only one is active** | Yes |
| Active | The recipe used by default when creating a work order | Yes |
| **Output quantity** | The number of finished units produced by **one batch** — default 1 | Yes |
| Notes | Free description | No |

### Recipe lines

| Column | Description |
|---|---|
| Material | A product from the inventory catalog |
| Quantity | The material quantity per single batch |
| Unit cost | Pulled from the material's current cost and editable |
| Total | Computed = quantity × unit cost |

The recipe's total cost is the sum of its lines, and it is **the cost of one batch**, not the cost of a
finished unit — mind the difference when pricing.

<Warning>
"Output quantity" is not cosmetic. If a batch produces 10 cartons and you enter 1, expected output is
computed as a tenth of reality and cost is spread over the wrong count. Check this field before any order.
</Warning>

---

## Work orders — a strict state machine

```mermaid
stateDiagram-v2
    state "Planned" as planned
    state "In progress" as running
    state "Completed" as done
    state "Cancelled" as cancelled
    [*] --> planned
    planned --> running: Start — issue materials + WIP entry
    planned --> cancelled: Cancel
    running --> done: Complete — delivery + cost
    running --> cancelled: Cancel with material return
    done --> [*]
    cancelled --> planned: Reopen clears the run traces
```

| Rule | Detail |
|---|---|
| Start | From "Planned" **only**; starting an in-progress or completed order is rejected |
| Complete | From "In progress" **only** |
| Cancel | From "Planned" or "In progress"; **a completed order is never cancelled** because production was delivered to stock |
| Double cancel | Blocked with "The order is already cancelled" |
| Editing lines | Order materials are **frozen after start** — adjust actual quantities at completion |

![Work orders screen](../assets/manufacturing/work-orders.png)

### Work order fields

| Field | Description | Required |
|---|---|---|
| Product | The finished product | Yes |
| Bill of materials | From the product's active recipes | Yes |
| **Quantity = number of batches** | How many times the recipe runs; **expected output = batches × BOM output quantity** | Yes |
| Planned start / end date | Time planning | No |
| Output warehouse | Where the finished product is received | No (default: first warehouse) |
| Batch number | **A lot number `YYYYMMDD-NNN` is generated automatically** if left blank | No |
| Supervisor | The employee responsible | No |
| Production costs | Labour / energy / packaging / other | No |
| Notes | Free description | No |

**Example:** a BOM with an output quantity of 10 cartons per batch. An order for **3 batches** gives an
expected output of **30 cartons**, and each material's requirement is its recipe quantity × 3.

<Note>
The estimated total cost is always computed **on the server** = material cost + production costs. Any
figure coming from the interface is ignored — the planned cost cannot be tampered with before start.
</Note>

---

## Start — issuing materials and the WIP entry

When you click "Start":

1. **Material availability gate:** the aggregate requirement **per material** (a material may appear in several lines) must exist. Any shortage fails the operation with "Insufficient stock to issue materials", detailing required and available for each short material.
2. **Issue:** materials are issued from **the warehouse with the highest balance for each**, and outbound movements are recorded with the order number as reference.
3. **WIP entry:** debit the work-in-progress inventory account `11302` with the total cost of issued materials / credit each material's inventory account with its cost.
4. **The actual start date** is stamped on the order.

### Pre-flight availability check

Before starting you can ask "how much can I produce?" — the screen shows each material's required versus
available, the **maximum producible number of batches** (governed by the scarcest material), and the
maximum output in units.

<Tip>
Use the availability check before scheduling any order. Discovering a shortage while an order sits in
"in progress" leaves WIP open with no output — distorted balances in `11302` until you resolve it.
</Tip>

---

## Completion — delivering finished goods and cost

| Step | Detail |
|---|---|
| Output | **Batches × BOM output quantity** — you can override the produced quantity and the actual warehouse at completion |
| Actual consumption | Default = planned. A different actual quantity automatically creates an **additional issue** (out) or a **surplus return** (in) |
| Delivery | Receipt into the output warehouse with an inbound movement "finished goods delivery" referencing the order number |
| Cost | **Total = actual material cost + production costs**; unit cost = total ÷ produced quantity |
| Product cost | Updated by **moving weighted average** per IAS 2 |
| Status | "Completed" plus an actual end date |

### The accounting entry at completion

- **Debit** finished goods inventory `11303` — the total production cost
- **Credit** the WIP account `11302` — the value of materials issued at start
- **Credit / debit** each material's inventory — consumption differences (additional issue credit / surplus debit)
- **Credit** the production cost accounts (`53101` labour, `53201` energy, `53301` packaging, `53401` other)

<Warning>
An unbalanced entry is rejected. Debit and credit are computed before posting, and any difference above
0.01 fails the operation with a message naming both amounts — no posting with half an entry missing.
</Warning>

### Precise completion controls

- **Receipt warehouse:** the explicit choice first, then the value saved on the order, then `manufacturing.default_fg_warehouse_id`, then the first warehouse — never a random warehouse.
- **Zero output is rejected:** completing with costs but no produced quantity fails with "Production quantity is zero" — no phantom finished value without a receipt.
- **Soft cost guard:** before the entry, each category is compared with its accumulated ledger cost; an overrun is **logged as a warning** and completion is allowed (simplified flows enter costs on the order directly). A strict block is a future option via `manufacturing.strictCostGuard`.
- **Accounts are configurable:** `default_wip`, `default_finished_goods`, and `default_production_*` from Default Accounts; the codes `11302`/`11303`/`53101–53501` are fallbacks only.

---

![Production cost — materials, labour, and overhead per finished batch](../assets/reports/production-cost.png)

## Cancellation

- **From "Planned":** a clean state change — no stock and no entries.
- **From "In progress":** issued materials are returned to stock by default (inbound movements in one atomic transaction) and the WIP entry is reversed: debit materials inventory / credit WIP.
- **Without a return** (damaged materials, for example): the WIP value is transferred debit to work order losses `53501` / credit WIP — an abnormal production loss per IAS 2.
- **After cancelling** you can "reopen" the order to "Planned", which clears the old run traces (actual dates, WIP value, actual quantities).

---

## Reports

![Production cost report](../assets/manufacturing/cost-report.png)

| Report | Content |
|---|---|
| **Production cost report** | Per order: material cost (planned/actual) + production costs + total + unit cost |
| **Variance analysis** | Planned versus actual by quantity and cost per material — highlights waste and savings |

![Variance analysis report](../assets/manufacturing/variance-report.png)

<Note>
The variance report reads the actual quantities stamped on the lines at the moment of completion. A
completed order cannot be edited later, so variance is fixed history that does not move with price changes.
</Note>

---

![Manufacturing variance — the gap between standard cost and actual cost per work order](../assets/reports/manufacturing-variance.png)

## A full numeric example

**Mango juice BOM (v2, active):** output quantity = **10 cartons per batch**.

| Material | Quantity | Unit cost | Total |
|---|---|---|---|
| Mango concentrate | 5 kg | 1,200 | 6,000 |
| Sugar | 2 kg | 800 | 1,600 |
| Empty cartons | 10 pcs | 150 | 1,500 |
| **Batch cost** | | | **9,100 YER** |

**1) Create:** an order for `Mango juice 1L`, BOM v2, **3 batches** → expected output **30 cartons**.
Production costs: labour 3,000 and energy 1,000. Numbering `WO-0001`, lot `20260912-001`.

**2) Start:** availability check: mango required 15 kg (40 available) ✓, sugar 6 kg (10 available) ✓,
cartons 30 (25 available) ✗ → clicking "Start" now gives "Insufficient stock to issue materials". After
restocking:

- Outbound movements: mango 15, sugar 6, cartons 30
- Entry: debit WIP `11302` **27,300** (15×1,200 + 6×800 + 30×150) / credit mango inventory 18,000, sugar 4,800, cartons 4,500

**3) Complete:** 15.5 kg of mango actually consumed (+0.5 variance → an additional issue), with 30
cartons produced:

- Actual material cost = 18,600 + 4,800 + 4,500 = **27,900**
- Total production cost = 27,900 + 3,000 + 1,000 = **31,900 YER**
- Unit cost = 31,900 ÷ 30 ≈ **1,063.33 YER**
- Entry: debit finished goods 31,900 / credit WIP 27,300 + credit mango 600 + credit labour 3,000 + credit energy 1,000 — **balanced 31,900 = 31,900** ✓
- Moving weighted average: with 20 cartons in stock at 950 → (20×950 + 30×1,063.33) ÷ 50 ≈ **1,018 YER**

---

## Fixed rules

- **Batches are the planning unit:** the order quantity is the number of times the recipe runs, not the number of units — check "output quantity" before any order.
- **WIP is reliable and live:** the value of materials between start and completion is visible in `11302`; a high balance means stuck, unfinished orders.
- **An actual quantity of 0 means "not entered"** and is treated as planned at completion.
- **Every movement and entry runs in one atomic transaction** — a failed entry cancels the stock movements, and the reverse.

---

## Common errors and fixes

| Message as shown | Cause | Fix |
|---|---|---|
| "Insufficient stock to issue materials (…)" | One or more materials short in aggregate | Restock or reduce the batches — the message shows required and available |
| "Cannot start a non-planned order" | The order is in progress or completed | The state machine prevents repetition — check the status |
| "Completion is available only for in-progress orders" | Completing an order that was never started | Start the order first so its materials are issued |
| "Cannot cancel a completed order" | Production was delivered to stock | Create a reversing order or use a stock adjustment |
| "Unbalanced entry: debit X ≠ credit Y" | Production costs with no matching accounts | Review default accounts `53101–53401` |
| "Work-in-progress account (11302) not found" | An incomplete chart of accounts | Set up the default accounts |

<AccordionGroup>
  <Accordion title="Why can't I edit materials after start?" icon="lock">
    Because start actually issued the materials and posted their entry. Editing quantities after issuing
    means an entry that does not match reality. If the recipe was wrong, cancel the order (materials are
    returned) and create a correct one.
  </Accordion>
  <Accordion title="Where do I see planned versus actual?" icon="chart-line">
    In the variance analysis report. It shows each material's planned quantity and cost against actual,
    exposing recurring waste that calls for a new BOM.
  </Accordion>
  <Accordion title="Should I edit the active BOM or create a new version?" icon="flask">
    Create a new version. Editing the active one erases the cost history of the old recipe and makes
    comparing earlier orders meaningless.
  </Accordion>
</AccordionGroup>

---

<Tip>
Refresh the "unit cost" on BOM lines periodically from the latest purchase prices, and review the variance
report monthly. Actual consumption consistently above plan means manufacturing waste or an outdated recipe
that needs review.
</Tip>

---

<CardGroup cols={2}>
  <Card title="Warehouses and balances" icon="warehouse" href="/en/07-inventory/02-warehouses-stock">
    The warehouses materials are issued from and finished goods are received into.
  </Card>
  <Card title="Inventory valuation" icon="calculator" href="/en/07-inventory/04-valuation">
    The moving weighted average basis that finished goods cost follows under IAS 2.
  </Card>
  <Card title="Default accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    Where WIP, finished goods, and the labour, energy, and packaging accounts are bound.
  </Card>
  <Card title="Journal entries" icon="file-invoice" href="/en/06-accounting/02-journal-entries">
    How to read the start and completion entries and verify their balance.
  </Card>
</CardGroup>

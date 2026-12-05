---
title: "Warehouses and Stock — Balances, Movements, and Transfers"
sidebarTitle: "Warehouses & Stock"
description: "Three connected screens: warehouse definitions linked to branches, real-time balances per product and warehouse, and goods moved by atomic, documented transfers."
slug: "en/07-inventory/02-warehouses-stock"
group: "Inventory"
language: "en"
created: 2026-09-12
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Warehouses and Stock — Balances, Movements, and Transfers

![Warehouses screen](../assets/inventory/warehouses.png)

<Info>
A balance is not one number — it is a **(product × warehouse) pair**. This distinction is what makes
inventory counting possible and reports honest: goods in a branch are not goods in the main store, even
when the product is the same. This page covers the three screens that guard this distinction:
warehouses, balances, and transfers.
</Info>

- **Access:** Inventory ← **Warehouses** (`/inventory/warehouses`) or **Stock** (`/inventory/stock`)
- **Permissions:** `inventory.view` to view, `inventory.create` / `inventory.edit` to add, edit, and transfer, `inventory.delete` to delete

---

## Map of the three screens

```mermaid
flowchart LR
    A["Warehouses · location definitions"] --> B["Stock · balance per product × warehouse"]
    B --> C["Transfers · move between two warehouses"]
    B --> D["Stock movements · log of every movement"]
    C -->|Complete| D
    D -->|In / Out| B
    E["Invoices, returns, and adjustments"] --> D
```

---

## Warehouses screen

**Purpose:** define storage locations and link them to branches. At least one warehouse must exist before any stock movement.

### Warehouse fields

| Field | Description | Required |
|---|---|---|
| **Name** | The warehouse name shown in all lists | Yes |
| **Code** | A short code (e.g. `WH-MAIN`) | Optional |
| **Branch** | Links the warehouse to one of the company's branches | Optional |
| **Active** | An inactive warehouse disappears from new pick lists | Yes |

### Buttons and KPI panel

- **"View stock"** on each card: a window showing every item in that warehouse specifically
  (product, quantity, unit, cost) plus the total stock value.
- Edit / delete — **deletion is blocked** if the warehouse holds balances or movements.
- **KPIs at the top:** total warehouses, active ones, linked branches, total stock value.

---

## Stock screen — live balances

![Stock balance screen by warehouse](../assets/inventory/stock.png)

**Purpose:** read each (product × warehouse) balance as it stands now, not as it stood in the monthly report.

### Columns

| Column | Description |
|---|---|
| Product | Name and code |
| Warehouse | Where the balance sits |
| Quantity | In the base unit |
| Unit | The name of the base unit |
| Cost | Product cost price × quantity = line value |
| Alert | A warning icon if the balance fell below the **minimum** (`min_stock_alert`) |

### Filters and KPIs

- **Search** by product name or code, a **warehouse filter**, and a **"show low only" filter**.
- **KPIs:** balance line count, total quantities, **number of low items** (with a "needs order" badge),
  and stock value.
- **Excel/PDF export** of the displayed balances.

<Note>
The stock value on this screen is **card cost price × quantity** — a quick operational read. The actual
accounting value depends on the valuation method and comes from the stock valuation report, and it may
differ from this figure under FIFO or standard cost. Details in [Valuation methods](/en/07-inventory/04-valuation).
</Note>

---

![Detailed inventory — the full item list with quantities and values](../assets/reports/inventory-detailed.png)

## Transfers tab — atomic moves

Moving goods from one warehouse to another with no sale and no purchase.

### Creating a transfer

| Field | Description | Required |
|---|---|---|
| **Transfer number** | Auto-numbered with the `TRF-` prefix from document sequences (generation can be disabled) | Automatic |
| **Product** | The item being moved | Yes |
| **Unit** | The unit of the moved quantity — converted internally to the base unit | Yes |
| **From warehouse** | The source of the outflow | Yes |
| **To warehouse** | The destination of the inflow — **the same warehouse is excluded** from the list | Yes |
| **Quantity** | The moved quantity | Yes |
| **Reference / notes** | Optional documentation — the `reference` field for paper documents | Optional |

### Transfer lifecycle

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Completed: Complete button
    Draft --> Cancelled: delete/cancel
    Completed --> [*]
    Cancelled --> [*]
    note right of Draft : No stock movement — editing and deletion allowed
    note right of Completed : Out and in movements — fixed record
```

| Status | Meaning | What you can do |
|---|---|---|
| **Draft** | Documented only — **stock has not moved yet** | Edit, delete, **complete** |
| **Completed** | Actually executed: out/in movements + updated balances | Read only |
| **Cancelled** | Cancelled before execution | Read only |

### The Complete button — a single transaction

<Steps>
  <Step title="Sufficiency check inside the database">
    If any line exceeds the source balance, the **whole** transaction fails — nothing moves partially and the transfer is never left half executed.
  </Step>
  <Step title="Create both movements">
    An outflow movement from the source and an inflow movement to the destination, both of type `transfer`.
  </Step>
  <Step title="Update both balances">
    Deduct from the source balance and add to the destination balance — a balance row is created for the destination if it does not exist.
  </Step>
  <Step title="Flip the status to Completed">
    The transfer becomes a fixed accounting record that cannot be deleted.
  </Step>
</Steps>

<Warning>
The sufficiency check runs **inside** the transaction, not before it. A pre-check in the UI alone is a race:
two simultaneous transfers read the same balance and then both write, leaving stock negative. The system
prevents this with an atomic check — so a transfer whose balance looked sufficient when opened may be rejected.
</Warning>

---

## Stock movements screen

![Stock movement log](../assets/inventory/transactions.png)

**Purpose:** a read-mostly log of everything that moved in stock, with its documentary source.

| Column | Description |
|---|---|
| Date | The date/time of the movement |
| Type | `in` / `out` / `adjustment_in` (surplus) / `adjustment_out` (shortage) / `transfer` |
| Product | Name and code |
| Warehouse | Where the movement happened |
| Quantity | In the base unit |
| Source document | The invoice/transfer/adjustment number that generated the movement |

### Filters and KPIs

- **Type filter**, date, product, and warehouse, plus a text search on the reference.
- **KPIs:** movement count per type + the total.
- **Excel/PDF export**.

### Manual entry of simple movements

The **"New movement"** button opens a simplified form: type (in/out/transfer/adjustment), product, warehouse,
quantity, and reference. An inflow movement **increases** the balance and an outflow **decreases** it, atomically,
creating the balance row if it does not exist.

<Warning>
A manually recorded `transfer` movement writes the line to the log **without moving the balances**. For an
actual move, use the Transfers tab and then **Complete**. Mixing the two creates a log that says "moved"
and a balance that says "not moved".
</Warning>

---

![Stock movement — every in and out per item and warehouse](../assets/reports/stock-movement.png)

## Numeric example — moving 5 cartons

<Steps>
  <Step title="Open the transfer">
    Stock screen ← **Transfers** tab ← **New transfer**. The number is `TRF-00007`.
  </Step>
  <Step title="Fill the line">
    Product "Orange Juice", unit **carton** (factor 12), quantity `5`.
  </Step>
  <Step title="Set both sides">
    From **Main Warehouse** (balance 240 pieces) to **Branch Warehouse**.
  </Step>
  <Step title="Save as draft">
    Nothing has changed in the balances yet — this is the correct behavior.
  </Step>
  <Step title="Complete the transfer">
    Review the line, then press **Complete**.
  </Step>
</Steps>

| Warehouse | Before (base unit) | After (base unit) |
|---|---:|---:|
| Main Warehouse | 240 | 240 − 60 = **180** |
| Branch Warehouse | 0 | **60** |

Two movements appear in the log: "transfer out" from Main and "transfer in" to Branch, both referencing `TRF-00007`.

---

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| "Transfer not found or not in draft status" | You pressed Complete on a completed transfer | The transfer is already executed — check the movements log |
| Completion failed for insufficient balance | The source balance is below the quantity (concurrent transfer or an undelivered receipt) | Reduce the quantity or post a receipt first |
| "At least one product must be added" | Saving a transfer with no lines | Add a product and a quantity |
| The warehouse is missing from the "To" list | It is the same as the source warehouse | Choose a different warehouse |
| A manual transfer movement did not change balances | A manual `transfer` type only writes the log | Use the Transfers tab, then **Complete** |
| Cannot delete a warehouse | It has balances or linked movements | Deactivate it instead of deleting |

---

## Tips

- **One warehouse per physical branch** — every balance and variance report builds on this split.
- **"View stock"** on a warehouse card is a quick count before a session, cheaper than a full report.
- **Make the movements log a daily habit:** filter type `out` for today and you see everything that actually left.
- **Never move goods "verbally"** between warehouses — the documented transfer is what protects you from phantom variances.
- **Export balances weekly** to Excel as a fast external archive that works even if the database goes down.

---

<CardGroup cols={2}>
  <Card title="Products" icon="box" href="/en/07-inventory/01-products">
    The base unit and factors that determine how every quantity here is read.
  </Card>
  <Card title="Stock adjustments" icon="arrows-rotate" href="/en/07-inventory/03-adjustments">
    When a physical count reveals a difference from the book balance.
  </Card>
  <Card title="Inventory valuation methods" icon="calculator" href="/en/07-inventory/04-valuation">
    How the quantity you see on the balances screen is priced.
  </Card>
  <Card title="Inventory reports hub" icon="chart-line" href="/en/14-reports/index">
    The item ledger, stock valuation, and low stock alert reports.
  </Card>
</CardGroup>

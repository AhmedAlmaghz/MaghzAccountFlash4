---
title: "Products — Item Card and Multiple Units"
sidebarTitle: "Products"
description: "The complete product card: code and barcode, multiple units with conversion factors, prices, stock thresholds, and the opening balance that is posted once."
slug: "en/07-inventory/01-products"
group: "Inventory"
language: "en"
created: 2026-09-12
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Products — Item Card and Multiple Units

![Product list with filters and export](../assets/inventory/products.png)

<Info>
Every stock figure in the system traces back to this card. The product is the reference that invoices,
adjustments, and valuations read: it defines the **base unit** in which balances are stored, the
**cost** on which cost entries are built, and the **thresholds** the low stock report runs on.
An incomplete card here means incomplete reports in every module that touches stock.
</Info>

- **Access:** Sidebar ← Inventory ← Products (`/inventory/products`)
- **Permissions:** `inventory.view` to view, `inventory.create` / `inventory.edit` to add and edit, `inventory.delete` to delete
- **Global search:** `Ctrl+K` reaches the product by name or code from any screen

---

## Product list

A `DynamicTable` showing: code, Arabic name, barcode, unit, cost price, selling price, categories,
active status, and action buttons.

| Element | Behavior |
|---|---|
| **Search** | Searches the Arabic and English names, code, barcode, and `SKU` together |
| **Filters** | Category, product type, active status — each column has its own filter |
| **Columns** | Hide or show table columns, and the preference is saved per user |
| **Pagination** | Server-side — the list handles thousands of items |
| **Export** | **Excel** and **PDF** buttons export the filtered view |

---

## New product screen

### Fields

| Field | Description | Required |
|---|---|---|
| **Code** | Auto-generated with the `PRD-` prefix from document sequences; generation can be disabled in sequence settings and the code typed manually | Automatic |
| **Arabic / English name** | The Arabic name is what appears in invoices and reports | Arabic |
| **Barcode** | The identifier scanned in POS — camera capture or manual entry | Optional |
| **SKU** | Internal stock keeping unit for sorting and review | Optional |
| **Base unit** | The unit stock is stored in (piece, kilo…) — all balances are held in it | Yes |
| **Product type** | From the product types defined in Settings | Optional |
| **Categories** | **Multiple** — select one or more | Optional |
| **Cost price** | The initial purchase cost — read by cost and valuation entries | Yes |
| **Selling price** | The default selling price of the base unit | Yes |
| **Image** | Upload a file or capture with the camera — shown on the card and in POS | Optional |
| **Minimum stock** | Fall below it and the item appears in the low stock alert | Optional |
| **Maximum stock** | The desired storage ceiling | Optional |
| **Reorder point** | The quantity at which a purchase order should be raised | Optional |
| **Active** | An inactive product does not appear in new invoices | Yes |

<Note>
`standard_cost` is a field separate from "cost price". It only takes effect when the standard valuation
method is selected, and its role is documented in [Inventory valuation methods](/en/07-inventory/04-valuation).
If you are on weighted average you do not need to fill it: falling back to cost price is the expected behavior.
</Note>

---

## Opening balance — posted once

This section appears only when **creating** a product:

| Field | Description |
|---|---|
| **Opening balance (quantity)** | The quantity available before you start using the system |
| **Opening warehouse** | The warehouse the quantity is placed in |

On save, one **stock movement** is created with the quantity in the chosen warehouse, plus a **journal entry**:
debit "Inventory" × quantity × cost price / credit "Opening equity account". The field is then **locked** —
no second opening balance from the same window, and any later correction goes through a stock adjustment.

| Account | Debit | Credit |
|---|---|---|
| Inventory | quantity × cost price | |
| Opening equity | | quantity × cost price |

<Warning>
The opening balance is not a workaround for goods that arrived after go-live. Goods that actually arrived
must be entered through a posted purchase invoice — otherwise the cost loses its documentary source and
the purchases report no longer matches inventory.
</Warning>

---

## Multiple units — the heart of the card

Each product has its own units table; each unit is a separate row in it:

| Field | Description |
|---|---|
| **Unit** | From the units of measure defined in Settings (carton, dozen…) |
| **Conversion factor** | How many base units it equals — a carton = 12 |
| **Own selling price** | The selling price of this unit; suggested as the base selling price × factor, and editable |
| **Own purchase price** | The same logic using the cost price |
| **Own barcode** | Optional — some companies use a different barcode for the carton |
| **Base unit** | The `is_base` flag — its factor is always 1 and it carries the card's prices |
| **Default sales unit** | Selected automatically when selling the product |
| **Default purchase unit** | Selected automatically when purchasing |

### How the factor crosses into documents

```mermaid
flowchart LR
    A["Product card · carton = 12"] --> B["Invoice line: 2 cartons"]
    B --> C["Saving the line freezes · unit_factor = 12 · base_quantity = 24"]
    C --> D["Post the invoice"]
    D --> E["Outflow movement of 24 · in base units"]
    C --> F["Factor edited later · to 10"]
    F --> G["The old document stays at 24 · not recalculated"]
```

**Governing rules:**

- **Stock is always stored in the base unit** — selling a carton (factor 12) deducts 12 base units.
- **Documents freeze the factor at creation:** `unit_factor` and `base_quantity` are stored with the line;
  editing the factor later does not change old documents — this is what keeps the item ledger explicable a year later.
- Every product keeps at least one base unit — the only unit cannot be deleted.
- One base unit, one default sales unit, and one default purchase unit per product
  (choosing one clears the flag from the rest automatically).
- Editing the cost or selling price on the card **syncs** the base unit automatically.

<Warning>
Unit-specific prices are **deliberately independent**. Editing the piece price does not reprice the carton
automatically. If you want to keep the relationship (carton price = 12 × piece), you must update it by hand
from the Units tab — otherwise you sell the carton at an old price and the system will not complain.
</Warning>

---

## Product details window

| Tab | Content |
|---|---|
| **Details** | All card fields + categories + image |
| **Units** | The multiple units table with factors, prices, and flags |
| **Stock by warehouse** | The balance per warehouse, with status coloring: **Critical** (below minimum) / **Warning** (at the reorder point) / normal |

---

![Item ledger — one item’s movements with a running quantity and balance](../assets/reports/inventory-item-ledger.png)

## Product lifecycle

| Status | Meaning | What you can do |
|---|---|---|
| **Active** | Appears in all documents and reports | Sell, buy, and transfer it |
| **Inactive** | Hidden from new documents, still present in historical reports | Edit its data, reactivate it |
| **Deleted** | Permanent deletion — allowed only if it has no movements | — |

<Note>
Deactivation is not cosmetic archiving: an inactive product disappears from the pick lists in new invoices
immediately, while its historical statements stay intact. This is the right tool for a discontinued item, not deletion.
</Note>

---

## Full numeric example — a product with two units

Adding "Orange Juice" with an opening balance and a carton unit:

<Steps>
  <Step title="Open the product form">
    Inventory ← Products ← **New product**. The code appears automatically as `PRD-00012`.
  </Step>
  <Step title="Enter the identity">
    Name in the Arabic field "عصير برتقال", name in the English field `Orange Juice`. Base unit "piece",
    type "Beverages", categories: "Beverages" + "Foodstuffs".
  </Step>
  <Step title="Set prices and barcode">
    Cost price `500` YER, selling price `750` YER. Barcode `6201120001234`, and `SKU` = `OJ-1L`.
  </Step>
  <Step title="Set the alert thresholds">
    Minimum `24`, reorder point `48`, maximum `500`.
  </Step>
  <Step title="Enter the opening balance">
    `240` pieces in "Main Warehouse" — it is posted once and the field is locked.
  </Step>
  <Step title="Add the carton unit">
    New row: unit "carton", factor `12`, suggested selling price `750 × 12 = 9,000` YER,
    suggested purchase price `500 × 12 = 6,000` YER. Mark it as the **default sales unit**.
  </Step>
  <Step title="Save and review the entry">
    On save an opening movement of 240 pieces is created, with an entry of `240 × 500 = 120,000` YER.
  </Step>
</Steps>

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Inventory | 120,000 | |
| Opening equity | | 120,000 |

Selling one "carton" later deducts exactly `12` base pieces, not one.

---

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| "Cannot delete the only unit of a product" | Trying to delete the product's only unit | Add another unit first — the base unit always remains |
| "Cannot delete customer/product with existing…" | The product has invoices or movements | Deactivate the product instead of deleting it |
| The opening balance is rejected after creation | The field is locked after the first save | Use a stock adjustment or a purchase invoice |
| The barcode does not work in POS | Mismatched barcode or inactive product | Check the format and the product's active status |
| The carton price did not change with the piece price | Unit-specific prices are deliberately independent | Edit the unit price by hand from the Units tab |
| The item shows "low" although quantity exists | The balance is spread across another warehouse | Check the "Stock by warehouse" tab before concluding |

---

## Tips

- **Follow the right order:** warehouses, then units of measure in Settings, then products — each
  product depends on what precedes it, or you will redo the work.
- **A consistent `SKU`** (`category-size`, e.g. `OJ-1L`) eases sorting and export and reduces duplication.
- **Fill the thresholds from day one** — the low stock report does not work without `min_stock`. A number without a threshold is a number without an alert.
- **Make the default sales unit the most traded one** to cut cashier clicks in POS.
- **Do not repeat the name in Latin letters** in both fields; a genuine English name improves search without noise.

---

<CardGroup cols={2}>
  <Card title="Warehouses and stock" icon="warehouse" href="/en/07-inventory/02-warehouses-stock">
    Where this product's balances live and how they are read per warehouse.
  </Card>
  <Card title="Inventory valuation methods" icon="calculator" href="/en/07-inventory/04-valuation">
    How the cost price becomes an actual cost of goods sold.
  </Card>
  <Card title="Stock adjustments" icon="arrows-rotate" href="/en/07-inventory/03-adjustments">
    Correcting balances when the physical count does not match the book.
  </Card>
  <Card title="Document sequences" icon="list-check" href="/en/04-settings/04-document-sequences">
    The `PRD-` prefix, numbering length, and yearly reset rules.
  </Card>
</CardGroup>

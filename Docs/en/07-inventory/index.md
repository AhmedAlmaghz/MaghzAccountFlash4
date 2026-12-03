---
title: "Inventory — User Guide"
sidebarTitle: "Inventory"
description: "Full control of the goods cycle: products and units, warehouses, balances, movements, transfers, and stock adjustments."
slug: "en/07-inventory/index"
group: "Inventory"
language: "en"
created: 2026-09-12
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Inventory — User Guide

<Info>
Full control of the goods cycle: products and units, warehouses, balances, movements, transfers, and stock
adjustments. Every balance you see here was produced by a posted document — none of it was typed by hand.
</Info>

## Overview

Inventory is the heart of perpetual inventory in the system: every posted sales invoice takes goods out, every posted purchase invoice brings them in, and every stock adjustment corrects a difference — all of it automatic, each movement paired with a journal entry.

Open the module from **Sidebar ← Inventory** (`/inventory`). The hub page shows navigation cards with live counters.

## Access and permissions

| Action | Permission |
|---|---|
| View products, warehouses, balances, and movements | `inventory.view` |
| Add or edit a product, warehouse, transfer, or adjustment | `inventory.create` / `inventory.edit` |
| Delete | `inventory.delete` |
| Post a stock adjustment | `inventory.edit` (with prior approval) |

- All data is isolated per company (`company_id`) — you only see the active company's data.
- The `viewer` role is read-only, with no add or edit buttons.

## Inventory hub page

Opening `/inventory` shows the main navigation cards, each with a live counter:

| Card | Route | Live counter | Description |
|---|---|---|---|
| **Products** | `/inventory/products` | Total products | Manage products, categories, and prices |
| **Warehouses** | `/inventory/warehouses` | Warehouse count | Warehouses and their link to branches |
| **Stock** | `/inventory/stock` | Balance line count | Stock balances and inter-warehouse transfers |
| **Movements** | `/inventory/transactions` | Total quantity moved | In, out, adjustment, and transfer movements |
| **Adjustments** | `/inventory/adjustments` | — | Stock counts and differences |
| **Low stock alert** | `/reports/low-stock-alert` | Items below minimum | Report of items under the minimum level |

## Related reports

Under **Sidebar ← Reports hub** you find the inventory reports:

| Report | Purpose |
|---|---|
| **Low Stock Alert** | Items whose balance reached the minimum or the reorder point |
| **Item Ledger** | Detailed movement statement for one item over a period |
| **Stock Valuation** | Inventory value at cost: quantity × cost price — the three methods (average / FIFO / standard) are documented in `04-valuation.md` |

![Low stock alert — items that fell to or below their reorder point](../assets/reports/low-stock-alert.png)

## Module structure

```
Inventory
├── Products          ← product card + multiple units + opening balance
├── Warehouses        ← warehouse definitions + per-warehouse stock view
├── Stock             ← balances + Transfers tab (TRF-)
├── Stock movements   ← log of every movement (in / out / adjustment / transfer)
├── Adjustments       ← stock count and the approve/post cycle (ADJ-)
└── Valuation methods ← weighted average / FIFO / standard + layers (04-valuation.md)
```

## Key rules

| Rule | Detail |
|---|---|
| Stock is held in the base unit | All balances and movements are stored **in the base unit** — documents freeze the conversion factor at creation time |
| Posting moves stock | Nothing changes in the balances until the document is **posted** — drafts have no effect |
| One entry per movement | Posting generates the **journal entry** automatically (inventory / cost / count difference) |
| Balances are not editable by hand | A balance changes only through a document: invoice, return, transfer, adjustment, or a simple manual movement |
| Isolated per warehouse | The balance is tracked for each (product × warehouse) pair separately |

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| Balance unchanged after saving an invoice | The invoice is still a **draft** | Post the invoice to move stock and issue the entry |
| Quantity appeared in the base unit although you sold by the carton | Stock is always in the base unit | Expected — 2 cartons deduct 24 base units |
| Cannot delete the product's only unit | Every product must keep at least one base unit | Add another unit first, then delete |
| The transfer's **Complete** button is disabled | The transfer is completed or is not a draft | Create a new transfer |
| Cannot post an adjustment | The difference is zero or it was not approved | Approve it first; a zero difference is not posted at all |

## Tips

- Define **warehouses** first, then **units** (in Settings), then **products** — that order saves rework.
- Enter each product's **opening balance** once, at creation; you cannot enter it later from the same window.
- Check the **Low stock alert** card daily — the live counter reveals what needs a purchase order now.
- Use **transfers** to move goods between warehouses instead of adjustments — a transfer tracks both sides.
- Make **adjustment** your last resort: for physical counts and counting errors, not for fixing document mistakes.

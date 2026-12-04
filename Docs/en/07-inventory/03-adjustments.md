---
title: "Stock Adjustments — Counting, Approval, and Posting"
sidebarTitle: "Stock Adjustments (Stock Counts)"
description: "Document count differences between the book quantity and the actual quantity: multiple items in one document, draft autosave, and an atomic posting that corrects the balance and books the difference."
slug: "en/07-inventory/03-adjustments"
group: "Inventory"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Stock Adjustments — Counting, Approval, and Posting

![Stock adjustment screen](../assets/inventory/adjustments.png)

<Info>
The book balance is a small lie we accept temporarily: goods get stolen, damaged, miscounted, or lose their
packaging. An adjustment is the document that admits this plainly — and turns the difference into a
**balance correction** and a **journal entry** in one step. The alternative (silently editing the balance)
hides the loss and makes the margin report false.
</Info>

- **Access:** Inventory ← Adjustments (`/inventory/adjustments`)
- **Permissions:** `inventory.view` to view, `inventory.create` / `inventory.edit` to create, edit, approve, and post, `inventory.delete` to delete

---

## What is new in this release

Releases `0.36.13`–`0.36.15` rebuilt the screen along three axes that change daily work:

| Change | Practical effect |
|---|---|
| **System quantity and cost are automatic** | Read from `stock` and `products` the moment you pick the product and warehouse — you do not type them |
| **Multiple items in one adjustment** | Count a whole shelf in one document instead of one document per item |
| **Signed difference** | `difference = actualQty − systemQty`; **negative = shortage**, **positive = surplus** |
| **Draft autosave** | The adjustment draft is saved to `localStorage` and restored after closing the screen or losing connection |
| **Preview and print** | A preview before posting, and a formal printable document with all lines |

<Note>
The difference is a **computed field, not an input**. Enter the actual quantity only; the system computes the
difference and decides the movement direction (`adjustment_in` for a surplus and `adjustment_out` for a shortage).
Any attempt to type the difference is overwritten on calculation.
</Note>

---

## Document lifecycle

```mermaid
stateDiagram-v2
    [*] --> Draft: Save
    Draft --> Approved: Approve button
    Draft --> Rejected: Discard
    Approved --> Posted: Post button
    Rejected --> [*]
    Posted --> [*]
    note right of Draft : Editing and deletion allowed — no effect on balance
    note right of Approved : Editing closed — awaiting posting
    note right of Posted : Balance corrected + entry — fixed, not editable
```

| Status | Meaning | What you can do |
|---|---|---|
| **Draft** | The result is entered and nobody has reviewed it | Edit, delete, **approve** |
| **Approved** | A permitted user reviewed and approved it | **Post** — editing is closed |
| **Posted** | Its effect is executed: balance correction + journal entry | Read and print only |
| **Rejected** | Discarded without execution | Read only |

---

## Adjustments screen and KPI panel

| KPI | Description |
|---|---|
| **Drafts** | Adjustments not yet approved |
| **Approved** | Awaiting posting |
| **Posted** | Executed their stock and accounting effect |
| **Positive differences** | Sum of increases (actual above book) |
| **Negative differences** | Sum of absolute shortages |
| **Net difference** | Positive minus negative |

---

## Adjustment fields

### Header

| Field | Description | Required |
|---|---|---|
| **Adjustment number** | `ADJ-` prefix from document sequences | Automatic |
| **Date** | The count date — drives the tax period it posts into | Yes |
| **Default warehouse** | Applied to lines that do not specify a warehouse | Optional |
| **Overall reason** | Shown in the entry and the movements log at document level | Optional |

### Lines — multiple items in one document

| Field | Description | Entry |
|---|---|---|
| **Product** | The counted item | Manual |
| **Warehouse** | The count location — may differ between lines | Manual (or the default) |
| **System quantity** | The current book balance, read from `stock` automatically | **Automatic** |
| **Unit cost** | Read from `products.cost_price` automatically and remains editable | **Automatic** |
| **Actual quantity** | What was actually counted on the shelves | **Manual** |
| **Difference** | `actual − system` — green for positive, red for negative | **Computed** |
| **Line reason** | Damage, failure, measurement error — more precise than an overall reason | Optional |

<Warning>
"System quantity" is a snapshot at entry, not a promise. If you post an invoice for the same item after
entering the adjustment but before posting it, the balance has changed — and posting **sets the balance to the
actual quantity**, wiping out that invoice's effect without anyone noticing. Count in a window with no
movement, or review the lines before posting.
</Warning>

---

## Posting effect

The **Post** button executes a single **atomic transaction**:

| Posting step | Effect |
|---|---|
| A stock movement per line | Type `adjustment_in` for a surplus or `adjustment_out` for a shortage, referencing `ADJ-…` and the reason |
| Balance correction | **Each item's balance is set to its actual quantity** in the relevant warehouse |
| One consolidated journal entry | A single balanced entry: total surplus and total shortage in one document |

### Journal effect

| Difference | Debit account | Credit account |
|---|---|---|
| **Negative** (count shortage) | Inventory shortage `52901` | Inventory `11301` |
| **Positive** (count surplus) | Inventory `11301` | Inventory surplus `41901` |

Each line's value is `|difference| × unit cost`, and surplus and shortage are summed into one entry. So fill
the unit cost accurately: it decides the size of the loss that will appear in the income statement.

<Note>
Shortages and surpluses do not net off in the entry. A document with a 2,000 shortage line and a 500 surplus
line produces two entries within one entry: debit shortage 2,000 / credit inventory 2,000, and debit inventory
500 / credit surplus 500. Showing them separately is what makes shortage-pattern analysis possible later.
</Note>

---

## Numeric example — counting two items in one document

A count in Main Warehouse dated `2026-09-12`: "Orange Juice" book 180 and actual 176, and "Sugar 50kg" book 40 and actual 43.

<Steps>
  <Step title="Open a new adjustment">
    Inventory ← Adjustments ← **New adjustment**. Date `2026-09-12`, default warehouse "Main".
  </Step>
  <Step title="Add the first line">
    Product "Orange Juice". System quantity shows `180` and cost `500`. Enter actual `176` → difference `−4`.
    Line reason: "packaging damage".
  </Step>
  <Step title="Add the second line">
    Product "Sugar 50kg". System quantity `40` and cost `1,000`. Enter actual `43` → difference `+3`.
  </Step>
  <Step title="Save as draft">
    The adjustment is saved as `ADJ-00003` in **Draft** status, and the draft keeps autosaving in the browser.
  </Step>
  <Step title="Approve, then post">
    Review the result with the storekeeper, press **Approve**, then **Post**.
  </Step>
</Steps>

| Effect | Detail |
|---|---|
| Two movements | `adjustment_out` of 4 referencing `ADJ-00003`, and `adjustment_in` of 3 with the same reference |
| Two balances | Juice = **176**, sugar = **43** |
| Shortage value | 4 × 500 = **2,000 YER** |
| Surplus value | 3 × 1,000 = **3,000 YER** |

The resulting journal entry:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Inventory shortage `52901` | 2,000 | |
| Inventory `11301` | | 2,000 |
| Inventory `11301` | 3,000 | |
| Inventory surplus `41901` | | 3,000 |

---

## Preview and print

- **Preview:** shows the document as it will print — header, lines, differences, system and actual totals,
  and the surplus and shortage values — before any commitment.
- **Print:** a formal document with company branding, the lines table, and an effect summary. It serves as an
  actual signature document with the storekeeper: whoever signs the paper knows they signed for the value of the difference.

<Note>
Printing is also available for posted adjustments — a paper archive of the adjustment remains a reference
when the accounts are reviewed months later, even if cost prices have changed.
</Note>

---

![Stock difference — the gap between system quantity and the counted quantity](../assets/reports/stock-diff.png)

## Key rules

| Rule | Detail |
|---|---|
| The difference is computed | `difference = actualQty − systemQty`; negative is a shortage, positive a surplus — do not type it |
| System quantity and cost are automatic | Read from `stock` and `products`, and only the cost stays editable before posting |
| One posting for all lines | Posting is one transaction: every line applies or none does |
| Posting sets the balance to actual | It neither adds nor subtracts — the final balance = the actual quantity |
| Zero difference, no entry | If actual equals system on every line there is no entry and no balance change — posting succeeds but produces nothing, so delete the document instead of posting it |
| Posted is fixed | No editing or deletion — correct with an opposing new adjustment |
| Post from Approved | The Post button appears only on an **approved** document; a draft is approved first |

---

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| The adjustment posted but no balance changed | The difference is zero on every line — posting succeeds with no entry and no correction | Delete the document if it was not an intentional count record |
| The Post button does not appear | The adjustment is still a draft | Approve it first |
| The Edit button is disabled | The adjustment is approved or posted | Editing is for drafts only; correct with a new adjustment |
| The entry came out at an unexpected value | The unit cost is blank or wrong on some line | Review each line's cost before posting — there is no edit after |
| The balance changed in an unexpected warehouse | A line had no warehouse so the default was applied | A posted adjustment is fixed — create a corrective adjustment in the right warehouse |
| "Tax period is closed" or "Fiscal year is locked" | The adjustment date falls inside a closed period | Choose a date in an open period or open the period |

---

## Tips

- **Separate the enterer from the approver.** One person counts and another approves — the cheapest internal
  control that catches entry errors.
- **Always fill the reason.** It is what appears in the entry and the movements log, and what answers the
  question two months later.
- **Watch the two monthly KPIs.** A recurring shortage pattern on one item is a security or procedural problem,
  not a counting error.
- **Do not use adjustments to fix document mistakes.** A wrong invoice is corrected with a return, not an
  adjustment — otherwise the value loses its documentary trace.
- **Count in batches.** A rolling count of a limited set of items every week is more accurate than closing the
  entire store once a year.
- **Print the document and sign it** at count time — the paper trail is what survives a later review.

---

<CardGroup cols={2}>
  <Card title="Warehouses and stock" icon="warehouse" href="/en/07-inventory/02-warehouses-stock">
    How to read the balances you compare the count result against.
  </Card>
  <Card title="Inventory valuation methods" icon="calculator" href="/en/07-inventory/04-valuation">
    How the accounting value of the difference is priced under each valuation method.
  </Card>
  <Card title="Default accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    The `default_inventory_shortage` and `default_inventory_surplus` accounts the posting reads.
  </Card>
  <Card title="Products" icon="box" href="/en/07-inventory/01-products">
    The cost price read automatically on every adjustment line.
  </Card>
</CardGroup>

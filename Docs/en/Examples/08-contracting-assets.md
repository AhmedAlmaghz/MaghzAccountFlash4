---
title: "Example 08 — Modern Construction (contracting and fixed assets)"
sidebarTitle: "Example 08"
description: "Equipment bought and capitalized the moment it is created, two months of depreciation into a credit contra account, progress billings and a full collection, materials in cash — ending with a profit of 1,200,000 YER and a net asset of 5,800,000."
slug: "en/Examples/08-contracting-assets"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Example 08 — Modern Construction (contracting and fixed assets)

![The fixed-asset and depreciation ledger](../assets/accounting/fixed-assets.png)

<Info>
The example that separates an **asset from an expense**: a mixer at 6,000,000 is capitalized, so it appears on the balance sheet as a net
asset of 5,800,000, not as an expense that erases the month's profit. It tests monthly depreciation into a **credit** contra account — never
deducted from the asset account directly. That is IAS 16 applied in the system.
</Info>

| Item | Value |
|---|---|
| Base currency | YER |
| Tax jurisdiction | `YE` |
| Equipment useful life | 60 months |

---

## Transaction chain

```mermaid
flowchart LR
    A["Buy mixer in cash 6,000,000"] --> B["12101 Asset at cost"]
    B --> C["January depreciation 100,000"]
    C --> D["February depreciation 100,000"]
    D --> E["12102 Accumulated 200,000"]
    F["Progress billing 2,500,000"] --> G["Collection 2,000,000 then 500,000"]
    H["Materials on credit 1,000,000"] --> I["Full payment"]
    J["Subcontractor 800,000"] --> K["Full payment"]
    G --> L["CLS-2026"]
    I --> L
    K --> L
    E --> L
```

## Master data

| Element | Detail |
|---|---|
| Cash box | `CB-CONST` → `11101` |
| Customer | The Towers project owner — progress billings on credit |
| Suppliers | Materials supplier + electrical subcontractor |
| Employees | Eng. Rami (site engineer), Abdo (labourer) |
| Products | Cement (bag/ton × 20), steel (ton) |
| Warehouse | Project site warehouse |
| Commercial path | Tender, then quotation, then award, then the current project |

## Opening balance (01-01)

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 8,000,000 | |
| Capital `31101` | | 8,000,000 |

## Dated transactions

| Date | Document | Transaction | Amount (YER) |
|---|---|---|---:|
| 01-03 | Fixed asset | Mixer bought in cash `FA-0001` — capitalized on creation | 6,000,000 |
| 01-10 | Depreciation | January, one of 60 months | 100,000 |
| 01-12 | Purchase invoice | Materials on credit | 1,000,000 |
| 01-15 | Sales invoice | Project progress billing on credit `41102` | 2,500,000 |
| 01-20 | Receipt voucher | Partial collection, linked | 2,000,000 |
| 01-22 | Payment voucher | Subcontractor `52301` | 800,000 |
| 01-25 | Payment voucher | Materials supplier payment | 1,000,000 |
| 01-28 | Payment voucher | Salaries in cash | 300,000 |
| 02-10 | Depreciation | February | 100,000 |
| 02-12 | Receipt voucher | Collection of the remaining billing | 500,000 |
| 02-15 | Purchase invoice | Cement in cash | 200,000 |
| 02-18 | Payment voucher | Subcontractor payment | 800,000 |

## Entry path

<Steps>
  <Step title="Create the asset card FA-0001">
    Cost 6,000,000, life 60 months, depreciation start 01-03, and the accounts `12101` and `12102`.
  </Step>
  <Step title="Post the cash equipment purchase">
    `12101` debited 6,000,000 against `11101` — not an expense. Capitalization is mandatory under IAS 16.
  </Step>
  <Step title="Run monthly depreciation">
    6,000,000 ÷ 60 = 100,000 to `52601` as a debit and `12102` as a credit, repeated each month.
  </Step>
  <Step title="Issue the progress billing">
    2,500,000 to `41102`; a quotation and a tender create no revenue before execution.
  </Step>
  <Step title="Record materials, the subcontractor, and the collection">
    Materials to `11301`, the subcontractor to `52301`, and the collection in two instalments leaving no balance.
  </Step>
  <Step title="Close after two months">
    Confirm the net asset is 5,800,000, then post `CLS-2026`.
  </Step>
</Steps>

---

## Posted entries

| Ref | Description | Debit | Credit |
|---|---|---:|---:|
| OPEN | Opening | 8,000,000 | 8,000,000 |
| FA-01 | Capitalization: `12101` / `11101` | 6,000,000 | 6,000,000 |
| FA-02 | January depreciation: `52601` / `12102` | 100,000 | 100,000 |
| P-01 | Materials: `11301` / `21101` | 1,000,000 | 1,000,000 |
| S-01 | Progress billing: `11201` / `41102` | 2,500,000 | 2,500,000 |
| R-01 | Collection: `11101` / `11201` | 2,000,000 | 2,000,000 |
| X-01 | Subcontractor: `52301` / `21101` | 800,000 | 800,000 |
| V-01 | Materials payment: `21101` / `11101` | 1,000,000 | 1,000,000 |
| X-02 | Salaries: `52101` / `11101` | 300,000 | 300,000 |
| FA-03 | February depreciation: `52601` / `12102` | 100,000 | 100,000 |
| R-02 | Remaining collection: `11101` / `11201` | 500,000 | 500,000 |
| P-02 | Cement in cash: `11301` / `11101` | 200,000 | 200,000 |
| V-02 | Subcontractor payment: `21101` / `11101` | 800,000 | 800,000 |

<Warning>
Capitalization is not optional. Buying the equipment is recorded in `12101` asset by asset, and depreciation goes to `12102`
as a **credit** contra account and never reduces the asset account. Deducting depreciation from `12101` directly loses you the
historical cost and makes the fixed-asset report meaningless.
</Warning>

### The asset in three figures

| Item | Amount (YER) |
|---|---:|
| Historical cost `12101` | 6,000,000 |
| Accumulated depreciation `12102` | (200,000) |
| **Net book value** | **5,800,000** |

Monthly depreciation = 6,000,000 ÷ 60 = 100,000. Two months = 200,000.

---

## Trial balance

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 2,200,000 | |
| Inventory `11301` (1,000,000 + 200,000) | 1,200,000 | |
| Assets at cost `12101` | 6,000,000 | |
| Accumulated depreciation `12102` | | 200,000 |
| Capital `31101` | | 8,000,000 |
| Services `41102` | | 2,500,000 |
| Salaries `52101` | 300,000 | |
| Miscellaneous (subcontractor) `52301` | 800,000 | |
| Depreciation `52601` (100,000 + 100,000) | 200,000 | |
| **Total** | **10,700,000** | **10,700,000** |

Customers are zero (2,500,000 − 2,000,000 − 500,000) and suppliers are zero (1,000,000 + 800,000 − 1,000,000 − 800,000) —
full collection and payment wipe the receivables and payables.

## Income statement

| Item | Amount (YER) |
|---|---:|
| Progress billing revenue | 2,500,000 |
| Subcontractor | (800,000) |
| Salaries | (300,000) |
| Two months of depreciation | (200,000) |
| **Net profit** | **1,200,000** |

## Balance sheet

| Item | Amount (YER) |
|---|---:|
| Cash 2,200,000 + materials 1,200,000 + net equipment 5,800,000 | 9,200,000 |
| Capital 8,000,000 + profit 1,200,000 | (9,200,000) |
| **Difference** | **0** |

## Cash flow

| Item | Amount (YER) |
|---|---:|
| Opening balance | 8,000,000 |
| Operating: collection 2,500,000 − supplier 1,000,000 − salaries 300,000 − subcontractor 800,000 − cement 200,000 | 200,000 |
| Investing: purchase of equipment | (6,000,000) |
| **Closing balance** | **2,200,000** |

---

## Closing entry `CLS-2026`

| Account | Debit | Credit |
|---|---:|---:|
| Services `41102` | 2,500,000 | |
| Salaries `52101` | | 300,000 |
| Miscellaneous `52301` | | 800,000 |
| Depreciation `52601` | | 200,000 |
| Retained earnings `32101` | | 1,200,000 |
| **Total** | **2,500,000** | **2,500,000** |

**Result:** after the close the trial balance totals **9,400,000**. Debit: cash 2,200,000 + inventory 1,200,000 +
the asset at cost 6,000,000. Credit: accumulated depreciation 200,000 + capital 8,000,000 + retained earnings 1,200,000.
Net assets are 9,200,000 = 9,400,000 − 200,000, the same figure as the balance sheet.

---

## What can go wrong?

<AccordionGroup>
  <Accordion title="The receivables and payables are not zero" icon="users">
    The collection and payment were not completed or were not linked to their invoices. The 2,500,000 invoice was collected
    in full (2,000,000 + 500,000), and the materials 1,000,000 and subcontractor 800,000 were both paid in full.
  </Accordion>

  <Accordion title="Accumulated depreciation showed 100,000 instead of 200,000" icon="building">
    You ran one month of depreciation. The example spans February, and each month has its own entry; forgetting February
    inflates profit by 100,000 and shows the asset above its book value.
  </Accordion>

  <Accordion title="Inventory showed 1,000,000" icon="warehouse">
    The cash cement (200,000) was expensed directly. A cash purchase brings inventory into `11301` and takes cash out of `11101`;
    the expense appears only when it is issued to the project.
  </Accordion>

  <Accordion title="The most common error: the equipment as an expense" icon="triangle-exclamation">
    Recording 6,000,000 in expenses turns a profit of 1,200,000 into a loss of 4,800,000 and hides a 5,800,000 asset
    from the balance sheet. Capitalization is mandatory, not optional.
  </Accordion>

  <Accordion title="Revenue appeared from the tender" icon="tag">
    A quotation or a won tender creates no revenue and no receivable. Revenue is recognized only by the posted progress billing;
    issuing an invoice before execution inflates revenue and breaks accrual accounting.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Fixed assets and depreciation" icon="building" href="/en/06-accounting/06-year-end-assets">
    Capitalization, depreciation, and disposal under IAS 16, step by step.
  </Card>
  <Card title="The balance sheet" icon="chart-line" href="/en/06-accounting/04-financial-reports">
    How the net asset and the accumulated account appear in the statement and the depreciation report.
  </Card>
  <Card title="Quotations" icon="tag" href="/en/08-sales/03-quotations">
    From quotation to progress billing — and why a quotation creates no revenue.
  </Card>
</CardGroup>

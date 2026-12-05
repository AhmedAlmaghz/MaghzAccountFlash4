---
title: "Year-End Close, Fixed Assets, and Reversal"
sidebarTitle: "Year-End Close and Assets"
description: "Seal the year with a CLS-YYYY entry, run a fixed asset register with capitalisation and monthly depreciation under IAS 16, and reverse posted documents without touching the past."
slug: "en/06-accounting/06-year-end-assets"
group: "Accounting & Finance"
language: "en"
created: 2026-09-20
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Year-End Close, Fixed Assets, and Reversal

![Year-end close screen — previewing and closing the year](../assets/accounting/year-end.png)

<Info>
Three tools protect the books from time manipulation: **year-end close** seals the year so it accepts nothing after today,
the **asset register** turns a capital purchase into an asset that depreciates monthly instead of an expense consumed once,
and **reversal** corrects a posted error without erasing its history. All three follow one principle: the past is not
edited, it is added to with an entry that explains it.
</Info>

- **Year-end close:** Accounting → Year-End Close — `/accounting/year-end`
- **Fixed assets:** Accounting → Fixed Assets — `/accounting/fixed-assets`
- **Reversal:** the "Reverse" button on posted entries, invoices, and vouchers
- **Permissions:** `accounting.view` to view, `accounting.create` to create an asset or run depreciation, `accounting.post` for closing and reversal

---

## Year-end close — sealing the year

| Item | Behaviour |
|---|---|
| Fiscal year | Its boundaries are derived from `fiscal_year_start` in the company data |
| "Preview" | `previewFiscalClose` — the year's revenue, expenses, and expected net |
| "Close the year" | `closeFiscalYear` — posts the `CLS-YYYY` entry and flips the status to `closed` |
| Sub-periods | Monthly/quarterly/half-yearly generation, with each closable temporarily or finally |

### The year's lifecycle

| Status | Meaning | Effect on posting |
|---|---|---|
| **Open** (`open`) | The normal working state | Normal posting + close preview |
| **Soft closed** (`soft_closed`) | A month or quarter under review | **Rejects** operational posting — but is reopenable |
| **Closed** (`closed`) | Sealed with the `CLS-YYYY` entry | No posting with any date inside it |

```mermaid
flowchart LR
    A["Year open"] -->|"soft close · review"| B["soft_closed"]
    B -->|"reopen"| A
    B -->|"final close"| C["closed · + CLS-YYYY entry"]
    A -->|"final close directly"| C
    C -->|"no return"| D["Archive · corrections in an open year"]
```

### Numeric example — closing 2026

Year 2026: revenue **12,000,000** and expenses **9,500,000**, net **2,500,000** profit.

<Steps>
  <Step title="Preview">
    Select the year `2026` and press "Preview". The system shows total revenue, total expenses, and the expected net to be posted to retained earnings.
  </Step>
  <Step title="Close">
    Press "Close the year". A single entry referenced `CLS-2026` is posted.
  </Step>
  <Step title="Check the entry">
    Open the retained earnings ledger `32101` — it shows 2,500,000 on the credit side.
  </Step>
  <Step title="Confirm the year is closed">
    Any posting attempt dated inside 2026 is rejected with "Fiscal year 2026 is closed".
  </Step>
</Steps>

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Revenue accounts (closing) | 12,000,000 | |
| Expense accounts (closing) | | 9,500,000 |
| Retained earnings `32101` (net) | | 2,500,000 |
| **Total** | **12,000,000** | **12,000,000** |

The entry closes every revenue and expense account **on its own line** at its original total, then places the net in retained
earnings. So each side totals the larger of the two figures, not the net.

### Guards — what blocks the close

| Guard | Message |
|---|---|
| The year has not ended yet | "Cannot close a fiscal year that has not ended" |
| A later year is already closed | "Cannot close … — fiscal year … is already closed" |
| An earlier year is still open | "… an earlier fiscal year is still open — close from the oldest" |
| `CLS-2026` exists and the year is closed | "Fiscal year 2026 is already closed" |
| The retained earnings account is unassigned | "The retained earnings account is not configured (`default_retained_earnings`)" |

<Note>
Closing is **sequential in both directions**: you cannot close a year with an earlier year still open beneath it, nor a year
with a later year already closed above it. This prevents a time gap in the posted balances.
</Note>

---

## Fixed assets — from expense to asset

![Fixed asset register — cost, accumulated depreciation, and status](../assets/accounting/fixed-assets.png)

IAS 16 requires recognising an asset at its cost, allocating that cost over its useful life, and derecognising it on
disposal. The register does this at three moments: capitalisation, depreciation, disposal.

### Fields

| Field | Description |
|---|---|
| Code | Automatic from the sequence in the form `FA-0001` |
| Arabic / English name | The asset description as it appears on its card and in entries |
| Category | A free classification (vehicles, devices, furniture…) for reports |
| Purchase date | **Locks after the first posted depreciation** |
| Cost | **Never edited after creation** |
| Salvage value | Must be **less than cost**, otherwise depreciation stops silently |
| Life in months | Defaults to 60 |
| Method | `straight_line` for a fixed instalment, or `declining_balance` for double-declining |
| Status | `active` ← `disposed` — final |

```mermaid
erDiagram
    FIXED_ASSETS ||--o{ TRANSACTIONS : "generates"
    FIXED_ASSETS {
        varchar code "FA-0001"
        numeric cost "not editable"
        numeric salvage_value "< cost"
        integer useful_life_months
        varchar method "straight_line|declining_balance"
        numeric accumulated_depreciation
        varchar status "active|disposed"
    }
    TRANSACTIONS {
        varchar reference "CAP · DEP · DSP"
    }
```

![Asset depreciation — the straight-line schedule under IAS 16](../assets/reports/fixed-assets-depreciation.png)

### Capitalisation — the moment of creation, not after

Buying a delivery vehicle for **6,000,000** cash with a 60-month life and a straight-line instalment. When the funding
source "cash box" is selected, capitalisation is posted **with the creation of the register**, not as a later step:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Fixed asset cost `12101` | 6,000,000 | |
| Cash (the selected cash box) | | 6,000,000 |

<Warning>
An asset record without a capitalisation entry is an asset missing from the balance sheet and a hidden capital expense. That
is why capitalisation is part of the same transaction: if the entry fails, the record is not created, and vice versa.
</Warning>

### Monthly depreciation

Press **"Run depreciation"** for a specific month. The instalment = (6,000,000 − 0) ÷ 60 = **100,000**:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Depreciation expense `52601` | 100,000 | |
| Accumulated depreciation `12102` (a credit contra account) | | 100,000 |

Run rules:

| Rule | Detail |
|---|---|
| Idempotent on repeat | The reference `DEP-YYYY-MM-FA-0001` prevents posting the same month twice — a skip is safe, not an error |
| Rejects the future | No depreciation for a month that has not ended |
| Respects the close | A month inside a closed year is rejected before any write |
| Stops at salvage | The declining method never exceeds `cost − salvage` |
| One entry per asset | A monthly run produces one entry per asset, not a consolidated entry |

The two methods:

| Method | Formula | Note |
|---|---|---|
| Straight line | `(cost − salvage) ÷ life` monthly, capped at `cost − salvage` | The most common and the most predictable |
| Double declining | Twice the rate on the net book value, never below `salvage` | Higher depreciation in the early years |

### Disposal — sale or write-off

Selling the vehicle for **1,000,000** after accumulated depreciation of **2,000,000**. Net book value = 6,000,000 −
2,000,000 = **4,000,000**, and proceeds of 1,000,000 ← **a loss of 3,000,000**:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Accumulated depreciation `12102` | 2,000,000 | |
| Cash (proceeds) | 1,000,000 | |
| Disposal loss (miscellaneous expenses `52301`) | 3,000,000 | |
| Fixed asset cost `12101` | | 6,000,000 |
| **Total** | **6,000,000** | **6,000,000** |

Had the proceeds been 4,500,000, the difference would be a **gain of 500,000** posted as a credit to `41902` fixed asset
disposal gains. The rule is the same: `gain/loss = proceeds − NBV`, and the counterpart is either `41902` or `52301`.

<Steps>
  <Step title="Open the asset card">
    Fixed Assets → the asset → "Dispose". Enter the date, the proceeds, and the reason.
  </Step>
  <Step title="Choose the cash box">
    If the proceeds are greater than zero, choosing a cash box is **required** — otherwise the disposal is rejected.
  </Step>
  <Step title="Review the difference">
    The system computes NBV and classifies the difference as a gain or loss before posting. Verify the figure by hand.
  </Step>
  <Step title="Confirm">
    A `DSP-FA-0001` entry is issued and the asset flips to `disposed` in the same transaction.
  </Step>
</Steps>

### Revaluation under IAS 16

The standard allows measuring an asset after initial recognition at cost or by **revaluation** to fair value. This release
**has no separate revaluation screen**, and the cost field is not editable after the record is created.

<Warning>
If you want to apply the revaluation model, the only route today is a manual entry: debit `12101` by the increase and credit
a revaluation surplus account within equity (or the reverse on a decrease). But **the asset register will not know about
that entry**, so you will read one cost in the register and another in the books. So record the difference in a reference
file alongside the asset, or adopt the cost model until a full path is available.
</Warning>

| IAS 16 model | What the system does | What you need in addition |
|---|---|---|
| Cost model | Fully supported: capitalisation, depreciation, disposal | Nothing |
| Revaluation model | No screen | A manual entry + external tracking of the difference |

---

## True reversal

| Posted document | What reversal does | Effect |
|---|---|---|
| **Manual entry** | A `REV-0000123` mirror swapping debits ↔ credits | The original stays posted; the two entries net the effect to zero |
| **Sales/purchase invoice** | A real return **for the remainder only** per line (invoiced − previously returned) | Double reversal is mathematically impossible — a zero remainder is rejected |
| **Receipt/payment voucher** | A mirror of the **actual legs** of the original entry + the status flipped to `reversed` | No second reversal — the `REV-` guard rejects it |

```mermaid
flowchart LR
    A["Posted entry · posted"] --> B{"REV- reference exists?"}
    B -->|"Yes"| X["Rejected: already reversed"]
    B -->|"No"| C["Read the actual legs from the database"]
    C --> D["Add the mirror entry · REV in the reference"]
    D --> E["Zero effect · books balanced"]
    E --> F["Status = reversed"]
```

### Example — reversing a payment voucher

A posted payment voucher for **500,000** (rent expense debit / cash credit):

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Main cash box `11101` | 500,000 | |
| Rent expense `52201` | | 500,000 |

And the voucher flips to `reversed`. A second reversal attempt is rejected with "Already reversed".

<Note>
Reversal reads the **actual legs** from the database, not from a recomputed model. If exchange rates or costs changed after
posting, the mirror reflects what was actually paid — and that is the correct accounting treatment.
</Note>

## Governing rules

| Rule | Detail |
|---|---|
| A closed year is an archive | Any correction relating to it is recorded in the open year with an adjustment entry and a cross-reference |
| Cost and purchase date are locked | Cost is never edited; the purchase date locks after the first depreciation |
| Life, method, and salvage | Editable as prospective estimates, not retrospectively |
| Only a clean asset can be deleted | An asset with no posted depreciation is the only deletable one |
| `gain/loss = proceeds − NBV` | The counterpart is `41902` for a gain or `52301` for a loss |
| Invoice reversal = the remainder only | Rejecting zero prevents inflation |

## Common errors

| Message | Cause | Fix |
|---|---|---|
| "The year is already closed" / `CLS-2026` exists | A duplicate close | Nothing — the year is genuinely sealed |
| "Cannot close — an earlier year is still open" | A broken sequence | Close from the oldest to the newest |
| "Cannot close a fiscal year that has not ended" | The year-end date is in the future | Wait until the year ends |
| "The retained earnings account is not configured" | `default_retained_earnings` is empty | Link it from Default Accounts |
| "Already reversed" | A `REV-` reference exists | Review the existing reversing entry |
| "The invoice is fully reversed or returned" | The remainder is zero for every line | No new reversal — the items are covered |
| "Reversal applies to posted documents only" | Attempting to reverse a draft | Post first, or delete the draft |
| "Salvage value must be less than cost" | salvage ≥ cost | Lower the salvage value |
| "Cannot depreciate a future month" | The month has not ended | Run depreciation after the month ends |

<AccordionGroup>
  <Accordion title="Can a closed year be reopened?" icon="lock">
    `closed` is final — there is no path to undo it. `soft_closed` is reopenable because it is a review state, not a seal.
    So use the temporary close until the review is confirmed, and the final close only after the statements are approved.
  </Accordion>

  <Accordion title="Why was no depreciation entry created for a given month?" icon="calculator">
    Three reasons: the asset had not been purchased yet that month, the instalment is zero (the life ended or salvage was
    reached), or an entry already exists with the same reference. The screen shows the posted and skipped counts for each run.
  </Accordion>

  <Accordion title="An asset sold at a loss — does the income statement show it?" icon="chart-line">
    Yes, the loss lands on `52301` (miscellaneous expenses) and appears within the period's expenses. A gain lands on
    `41902` within revenue. Both also appear on the balance sheet in the cumulative effect on equity.
  </Accordion>

  <Accordion title="I reversed an entry and want to post it again — can I?" icon="arrows-rotate">
    No. Reversal closes the path on the original. Create a new, correct entry and use it. The reversing entry remains for
    documentation only.
  </Accordion>
</AccordionGroup>

## Tips

- **Close the year as soon as the statements are approved** — every day of delay is a window for errors dated in the past.
- **Name your assets with sequential `FA-` codes** and attach a photo and the invoice to each asset's attachments.
- **Before disposing, print the asset card** (cost − accumulated = net) and compare it with the sale price to anticipate the gain or loss.
- **Use the temporary close monthly** and reopen it when needed instead of waiting for year end.
- **Review the depreciation register before the year-end close** — a missing month of depreciation means a lower expense and an overstated profit.

<CardGroup cols={2}>
  <Card title="Financial Controls" icon="shield" href="/en/06-accounting/05-financial-controls">
    The gates that block posting in a closed year and how reversal works on each document.
  </Card>
  <Card title="Financial Reports" icon="chart-line" href="/en/06-accounting/04-financial-reports">
    Where depreciation appears in the income statement, cash flow, and balance sheet.
  </Card>
  <Card title="Default Accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    Linking the asset, depreciation, retained earnings, and disposal gain accounts.
  </Card>
  <Card title="Tax Periods" icon="percent" href="/en/06-accounting/07-vat-periods">
    The tax period is separate from the fiscal year — understand the difference before closing.
  </Card>
</CardGroup>

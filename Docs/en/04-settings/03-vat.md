---
title: "Value Added Tax"
sidebarTitle: "Value Added Tax"
description: "Tax types and their rates, the country standard rate, and the display options for discount, tax, and reference on invoices."
slug: "en/04-settings/03-vat"
group: "Settings"
language: "en"
created: 2026-09-12
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Value Added Tax

![VAT settings screen](../assets/settings/vat.png)

<Info>
This page holds two different things that are easily confused: the **tax types** the organization defines
(name, rate, and account), and the **country standard rate** read from the country selected in Company Information,
which is what invoices are actually calculated with. It also holds the **invoice display switches** that control what
appears on the printed document — and one of them does not just hide the tax, it cancels its calculation. Understand
the difference before any edit.
</Info>

- **Location:** Sidebar ← Settings ← Value Added Tax
- **Route:** `/settings/vat`

## Access and permissions

| Action | Permission |
|---|---|
| View types and options | `settings.view` |
| Add a tax type | `settings.create` |
| Edit a tax type | `settings.edit` |
| Delete a tax type | `settings.delete` |

Every add, edit, delete, or display switch toggle is written to the audit log.

## Where the applied rate comes from

```mermaid
flowchart TB
    A["Company country — settings.tax.country_code"] --> B["Country profile: SA 15% · AE 5% · EG 14% · YE 0%"]
    B --> C["Read the rate in app settings"]
    C --> D["Sales or purchase invoice"]
    D --> E["vatAmount = net × rate"]
    E --> F["Entry: VAT account default_vat_output"]
    G["Tax types on this page"] -.->|"fallback only when the country is missing"| C
```

| Source | Priority | Effect |
|---|---|---|
| The country in [Company information](/en/04-settings/01-company) | **First — controls invoices** | The standard rate from the country profile |
| The first enabled/active tax type on this page | Fallback only | Used when the country is not configured |
| The rate written in a tax type | Not applied to invoices | Administrative and historical reference |

<Warning>
**Editing a tax type's rate here does not change the tax on any invoice.** Invoices read the rate from the country,
so if you want 15% in Saudi Arabia the right place is the country card in Company Information, not the type row.
This is the most confusing thing on this page.
</Warning>

## Tax types: fields

| Field | Description | Required/Optional |
|---|---|---|
| Name | The tax type name (for example "VAT 15%", "Exempt", "Zero-rated") | Required |
| Rate | The tax rate from **0 to 100%**, with decimals supported (for example 5, 15, 7.5). Any negative value or one above 100 is rejected | Required |
| Accounting account | An account from the chart of accounts tied to the type for documentation and reporting. **Actual posting uses the default accounts** (`default_vat_output` / `default_vat_input`) | Optional (recommended) |
| Active | Active types appear as reference options; inactive ones stay saved but unused | Optional |

## Tax type buttons

| Button | Function |
|---|---|
| **New type** | Opens the add form, with a suggested starting rate of **15%** |
| **Save** | Validates the name (required) and the rate (between 0 and 100), then saves and writes to the audit log |
| **Edit** (pencil) | Opens the type in the edit form |
| **Delete** (trash) | An explicit confirmation box before final deletion |

## Invoice display options

Three switches in a card at the bottom of the page, at company level, apply to sales and purchase invoices together.

| Option | Settings key | Actual function |
|---|---|---|
| **Show discount** | `invoice.showDiscount` | When off, the discount field is hidden from invoice lines and is not included in the total |
| **Show VAT** | `invoice.showVat` | When off, the tax column is hidden **and the tax is not calculated at all** — total = net |
| **Show paper reference number** | `documents.showReference` | Shows the `reference` field and column for paper invoices (added in v0.36.4) |

<Note>
**Saving is instant:** each switch saves the moment it is toggled, with no save button, and the change is logged.
If the save fails, an error message appears and the switch returns to its stored value.
</Note>

<Tip>
The discount and tax switches are meant for exempt organizations or those that prefer simplified invoicing. If you are
taxable, keep both on; turning off `invoice.showVat` means simply **not charging tax**, not hiding a line.
</Tip>

## Full numeric example

A sales invoice worth **10,000 YER** in a jurisdiction with a 15% rate:

| Item | Calculation | Amount (YER) |
|---|---|---|
| Total before tax | — | 10,000 |
| VAT 15% | 10,000 × 0.15 | 1,500 |
| **Final total** | 10,000 + 1,500 | **11,500** |

**Accounting effect on posting** (using the default accounts):

| Account | Debit | Credit |
|---|---|---|
| Accounts receivable / cash box | 11,500 | |
| Sales | | 10,000 |
| VAT payable (`default_vat_output`) | | 1,500 |

<Note>
If the default tax account is not bound, the system falls back to a fixed account code (`VAT_PAYABLE` for sales and
`VAT_INPUT` for purchases). Bind it explicitly from [Default accounts](/en/04-settings/06-default-accounts) to ensure
every entry goes where you expect.
</Note>

## Workflow

<Steps>
  <Step title="Set the country first">
    Settings ← Company Information ← tax country card. This is what determines the actual rate.
  </Step>
  <Step title="Verify the displayed rate">
    At the top of the VAT page a "unified standard rate" card shows the country code and its rate — confirm it is the
    one you need before continuing.
  </Step>
  <Step title="Create the reference types">
    "New type", enter a descriptive name (for example "VAT 15%"), leave the rate at 15, choose the account for
    documentation, then save. Repeat for 5%, 0%, and "Exempt".
  </Step>
  <Step title="Bind the default tax accounts">
    From the Default accounts page, bind `default_vat_output` and `default_vat_input`. Without them the system still
    works, but on the fixed accounts.
  </Step>
  <Step title="Set the display switches">
    Enable or disable discount, tax, and reference according to what you want to appear on the printed document.
  </Step>
  <Step title="Issue a test invoice">
    Confirm the tax total = rate × total before tax, and that the entry goes to the correct tax account.
  </Step>
</Steps>

## Important rules

- **The rate comes from the country, not the type row.** Changing the rate in the type changes no invoice.
- **The rate is between 0 and 100 only** (step 0.01); anything else is rejected with an error message.
- **Deleting a type used on old invoices does not change them** — the tax is stored at its value at creation.
- **Turning off `invoice.showVat` zeroes the tax** on new documents; it does not merely hide it.
- **Discount and tax are header-level** — no line-level discount or tax override (v0.36.8/9).

## Common mistakes

<AccordionGroup>
  <Accordion title="'Invalid tax rate (0-100)'" icon="triangle-exclamation">
    The rate is negative or above 100. Enter a value inside the range; decimals such as 7.5 are accepted.
  </Accordion>
  <Accordion title="The invoice does not show a tax line" icon="receipt">
    Either `invoice.showVat` is off, or the country rate is zero (`YE`). Check both, in that order.
  </Accordion>
  <Accordion title="The tax does not appear on its account in the entry" icon="sitemap">
    The `default_vat_output` default account is not bound. Bind it from the Default accounts page.
    The account written inside the tax type is not enough for posting.
  </Accordion>
  <Accordion title="I changed the rate in the type and the invoice did not change" icon="percent">
    Expected behavior. The rate is read from the company country. Change the country in Company Information, or note
    that old invoices keep their original rate.
  </Accordion>
  <Accordion title="I do not see the 'New type' button" icon="lock">
    You are missing `settings.create`. The button is hidden, not disabled.
  </Accordion>
</AccordionGroup>

## Tips

- Put the rate in the type name ("Tax 15%") so the right one is chosen without going back to the number.
- Create a 0% type named "Tax exempt" instead of leaving invoices with no type — cleaner in reports.
- Bind sales types to a liability account (VAT payable) and purchase types to an asset account (VAT input)
  for a correct match at return time. See [Tax periods](/en/06-accounting/07-vat-periods).

<CardGroup cols={2}>
  <Card title="Company Information" icon="building" href="/en/04-settings/01-company">
    The tax country card that determines the actual rate.
  </Card>
  <Card title="Default Accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    Bind the sales and purchase tax accounts for posting.
  </Card>
  <Card title="Tax Jurisdictions" icon="tag" href="/en/17-tax-jurisdictions/index">
    Registration thresholds, each country's rates, and e-invoicing requirements.
  </Card>
  <Card title="Tax Periods" icon="file-invoice" href="/en/06-accounting/07-vat-periods">
    Period closing and the tax return built on these rates.
  </Card>
</CardGroup>

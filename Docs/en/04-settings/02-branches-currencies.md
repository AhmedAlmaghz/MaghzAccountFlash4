---
title: "Branches and Currencies"
sidebarTitle: "Branches and Currencies"
description: "Register company branches, define currencies and exchange rates against the base currency, and the conversion rules between them."
slug: "en/04-settings/02-branches-currencies"
group: "Settings"
language: "en"
created: 2026-09-12
version: "0.36.18"
author: "Ahmed Almaghz"
---

# Branches and Currencies

![Branch management screen](../assets/settings/branches.png)

<Info>
This page combines two connected sections: **branches** (the organization's activity locations that transactions and
cash boxes are tied to) and **currencies** (the base currency and the transaction currencies with their exchange rates).
The connection is practical, not organizational: company data needs a default currency, invoices need an exchange rate,
and every aggregated report needs a single base currency everything converts into. Exchange rate mistakes here show up
later as differences in every financial report.
</Info>

- **Branches:** Settings ← Branches — route `/settings/branches`
- **Currencies:** Settings ← Currencies — route `/settings/currencies`

```mermaid
flowchart LR
    A["Base currency — rate 1"] --> B["Transaction currencies — rate against base"]
    B --> C["Document in a foreign currency"]
    C --> D["Rate captured at creation"]
    D --> E["Base equivalent — computed on the server"]
    E --> F["Reports aggregated in one currency"]
```

## Part one: branches

- **Purpose:** register the organization's locations (head office and branches) and tie transactions to them.
- **Default branch:** the first **active** branch by creation date is the one proposed automatically on new documents.
  Order branch creation with that in mind.

### Branch fields

| Field | Description | Required/Optional |
|---|---|---|
| Name | The branch name as it appears on screens and documents | Required |
| Code | A short code for the branch (for example `SNA` for the Sana'a head office) | Optional |
| City | The city the branch is in | Optional |
| Phone | The branch contact phone | Optional |
| Active | Active branches appear in branch pickers; inactive ones stay saved but unused | Optional (default active) |

### Branch buttons

| Button | Function |
|---|---|
| **New branch** | Opens the add form above the table |
| **Save** | Saves the new branch or edit and writes it to the audit log |
| **Edit** (pencil) | Fills the form with the branch data for editing |
| **Delete** (trash) | Requires **explicit confirmation** before final deletion, and is written to the audit log |

### Example

| Name | Code | City | Phone | Status |
|---|---|---|---|---|
| Head office | SNA | Sana'a | 01-123456 | Active |
| Aden branch | ADN | Aden | 04-654321 | Active |
| Taiz branch (temporarily closed) | TAZ | Taiz | — | Inactive |

## Part two: currencies

![Currency and exchange rate management screen](../assets/settings/currencies.png)

### Currency fields

| Field | Description | Required/Optional |
|---|---|---|
| Code | The international currency code — **exactly 3 letters**. Length is what is checked on save, so always use the standard code (`YER`, `USD`, `SAR`), not a local abbreviation | Required |
| Name | The currency name (for example: Yemeni Rial, US Dollar) | Required |
| Symbol | The symbol displayed next to amounts (for example: YR, $) | Optional |
| Exchange rate | Its value against the base currency — see the rule below | Required (default 1) |
| Active | Only active currencies appear in currency pickers on invoices and vouchers | Optional (default active) |

### Currency buttons

| Button | Function |
|---|---|
| **New currency** | Opens the add form above the table |
| **Star** | **Set the currency as base** — a filled gold star means it is the base. Setting it moves the star from the previous currency automatically, so there are never two defaults |
| **Edit / Delete** | As usual, with confirmation for deletion. The delete button does not appear for the currency set as base, and neither does the star button |

<Warning>
**Do not delete the base currency even if the system allows the button.** All totals and financial reports are aggregated
in it, and deleting it leaves documents without an aggregation reference. The system hides the star from the base
currency but does not prevent deletion at the database level — that responsibility is yours. To change the base:
set another currency with the star first, then delete the old one if it is no longer used.
</Warning>

### Exchange rate rule

**`rate(currency) = how many units of the base currency equal 1 of this currency`**

The base currency always has a rate of `1` (the Yemeni Rial `YER` by default):

| Currency | Exchange rate | Meaning |
|---|---|---|
| `YER` | 1 | The base currency |
| `USD` | 1500 | 1 US Dollar = 1500 Yemeni Rial |
| `SAR` | 400 | 1 Saudi Riyal = 400 Yemeni Rial |

**Conversion formula:**

```
Converted value = value × source rate ÷ target rate
```

| Example | Calculation | Result |
|---|---|---|
| 100 USD ← YER | `100 × 1500 ÷ 1` | `150,000 YER` |
| 2,000 SAR ← USD | `2000 × 400 ÷ 1500` | `533.33 USD` |
| 100 USD ← SAR | `100 × 1500 ÷ 400` | `375 SAR` |

<Note>
This is the same formula applied in the code (`convertAmount`): multiply by the source rate and divide by the target rate.
So **do not store a USD-to-SAR rate**; store every currency against the base only, and conversion between two non-base
currencies passes through the base automatically. Inverting the rate (0.00067 instead of 1500) is the most common
mistake here and shows up as misleading numbers in every report.
</Note>

### What is stored with each foreign document

Every document in a non-base currency (invoice, receipt voucher, payment voucher) carries three values:

| Value | Description |
|---|---|
| **Currency** | The selected currency code (for example `USD`) |
| **Exchange rate at creation** | Captured from the Currencies page at creation; changing it later **does not modify** old documents |
| **Base currency equivalent** | The amount converted to the base — computed on the server at save, not in the browser |

This ensures aggregated reports stay accurate after rate fluctuations, and every document keeps its historical effect.

## Workflow

<Steps>
  <Step title="Create the head office">
    Settings ← Branches, enter the name (required), code, and city, then save. This branch will be proposed by default on documents.
  </Step>
  <Step title="Add the remaining branches">
    Repeat for each location. Keep closed branches saved and inactive instead of deleting them, so old transactions are not broken.
  </Step>
  <Step title="Define the currencies">
    Settings ← Currencies ← "New currency": a 3-letter code, name, symbol, and rate against the base.
  </Step>
  <Step title="Set the base currency">
    Click the star on the row of the required currency (usually `YER`). The star moves automatically.
  </Step>
  <Step title="Activate only what you will use">
    Deactivate unused currencies; every active currency appears in invoice pickers.
  </Step>
  <Step title="Link the company data">
    Return to [Company information](/en/04-settings/01-company) and choose the default currency from the list.
  </Step>
  <Step title="Review the audit log">
    After any bulk rate change, confirm the changes were made under your account only.
  </Step>
</Steps>

## Important rules

- **The rate is always against the base** — never store a cross rate between two foreign currencies.
- **Updating rates does not rewrite history:** new documents take the new rate, and old ones keep theirs.
- **There is only one base currency** — setting it moves the star and never adds a second.
- **Branches are not free text:** they are used in filtering and linking (for example tying a cash box to a branch) and in determining the default branch.
- **Every action is logged** in the audit log: add, edit, set as base, delete.

## Common mistakes

<AccordionGroup>
  <Accordion title="'Currency code and name are required'" icon="triangle-exclamation">
    You left the code or name empty. Both are required before any other check.
  </Accordion>
  <Accordion title="'Currency code must be 3 letters'" icon="filter">
    The length is not exactly 3. The check is on length, not character type, but always use the international Latin
    code (`USD` not `dollar`) so reports and exports stay consistent.
  </Accordion>
  <Accordion title="The star button does not appear for a certain currency" icon="coins">
    That currency is already the base. To change it, set another currency with the star first, then the star appears
    on the first one.
  </Accordion>
  <Accordion title="Converted amounts do not match my expectations" icon="calculator">
    An outdated rate, or one entered inverted. Remember: rate = the value of one unit in the base (`USD = 1500`, not `0.00067`).
  </Accordion>
  <Accordion title="The add and edit buttons do not appear" icon="lock">
    You are missing `settings.create` / `settings.edit` / `settings.delete`. The buttons are hidden, not disabled.
  </Accordion>
  <Accordion title="'Branch name is required'" icon="building">
    The branch name is empty. Enter it and save; the other fields are optional.
  </Accordion>
</AccordionGroup>

## Tips

- Name branches in a way that distinguishes them (city + activity) because they appear in many lists.
- Do not create currencies you will not use; every active currency increases the chance of a wrong selection on invoices.
- Review [Multi-currency](/en/16-multicurrency/index) before your first foreign transaction — it has the exchange rate rule
  and revaluation examples. For the accounting differences see
  [Foreign currency revaluation](/en/16-multicurrency/02-fx-revaluation).

<CardGroup cols={2}>
  <Card title="Company Information" icon="building" href="/en/04-settings/01-company">
    The default currency you choose here is read from there.
  </Card>
  <Card title="Multi-currency" icon="arrows-rotate" href="/en/16-multicurrency/index">
    Conversion, pricing, and difference rules with numeric examples.
  </Card>
  <Card title="Classifications and Cash Boxes" icon="cash-register" href="/en/04-settings/05-classifications">
    Every cash box is tied to a branch, and the branch determines its transactions.
  </Card>
  <Card title="VAT" icon="percent" href="/en/04-settings/03-vat">
    Tax is calculated in the document currency, then converted with it.
  </Card>
</CardGroup>

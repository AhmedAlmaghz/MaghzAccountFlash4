---
title: "Company Information"
sidebarTitle: "Company Information"
description: "The organization's official identity: logo, name, tax number, currency, calendar, and tax country — the source of every printed document."
slug: "en/04-settings/01-company"
group: "Settings"
language: "en"
created: 2026-09-12
version: "0.36.17"
author: "Ahmed Almaghz"
---

# Company Information

![Company information screen](../assets/settings/company.png)

<Info>
This page is your organization's **identity card** inside the system, and the first thing to configure after installation.
What you save here does not stay on this screen: the logo, name, and tax number are printed on every invoice and voucher,
the currency, calendar, and decimal places format every amount and date the other modules display, and the tax country
determines the tax rate invoices are calculated with. Set it once accurately, then return only for a deliberate change.
</Info>

- **Location:** Sidebar ← Settings ← Company Information
- **Route:** `/settings/company`
- **The settings landing page** opens this screen automatically

## Access and permissions

| Action | Permission |
|---|---|
| View the page | `settings.view` |
| Edit the data and save | `settings.edit` |

<Note>
Each card on the page (identity, tax country, valuation policy) has **its own save button**, enabled only when there is an
actual difference from what is stored. Someone with `settings.view` only sees the data and sees the buttons disabled —
this is intentional, not a system fault.
</Note>

## Fields

| Field | Description | Required/Optional |
|---|---|---|
| Company logo | An image uploaded from your device (any image format). **Maximum 2 MB** — larger files are rejected with an error message. Appears on invoices and printed documents | Optional |
| Name (Arabic) | The organization's official name in Arabic. **Required** — you cannot save without it | Required |
| Name (English) | The name in English, shown on English documents | Optional |
| Tax number | The number registered with the tax authority, shown on printed invoices | Optional |
| Default currency | A dropdown filled from **active currency codes** defined on the Currencies page (base currency first). If no currencies are defined yet, the field becomes free text (default `YER`) | Optional (default `YER`) |
| Calendar | Gregorian or Hijri. **The calendar choice changes the date formats available** in the next field | Optional (default Gregorian) |
| Date format | Hijri: `yyyy/MM/dd`, `DD/MM/YYYY`, `YYYY-MM-DD`. Gregorian: `yyyy-MM-dd`, `DD/MM/YYYY`, `YYYY/MM/DD` | Optional (default `yyyy-MM-dd`) |
| Decimal places | Number of decimals for displaying amounts, from **0 to 6**. A value outside the range is clamped on save (for example 9 is saved as 6) | Optional (default 2) |
| Fiscal year start | The start date of the fiscal year, which period reports are built on | Optional |
| Phone | The organization's phone number | Optional |
| Email | The organization's email (standard email field) | Optional |
| Address | The full text address | Optional |

## Buttons and actions

| Button | Function |
|---|---|
| **Save** | Saves all edits. **Disabled until an actual change occurs** — with no edit it stays grey. After saving, company data in memory updates immediately and appears on every screen without a restart |
| **Upload logo** | Opens a file picker; shows the new logo as soon as it is selected (before saving), and the actual upload happens on save |

## Where this data applies

```mermaid
flowchart TB
    A["Company information"] --> B["Header of every printed document"]
    A --> C["Display currency and reports"]
    A --> D["Date and amount formatting"]
    A --> E["Tax country"]
    E --> F["Tax rate on invoices"]
    C --> G["Aggregated totals"]
    D --> G
    F --> G
```

| Data | Where it is used |
|---|---|
| Logo | Header of invoices, vouchers, printed documents, and PDF exports |
| Name (Arabic/English) | Header of all documents + company name in the top bar |
| Tax number | Printed invoices and tax reports |
| Default currency | Display currency on every screen + the assumed currency for new documents |
| Date format and calendar | Every date field displayed on screens and documents |
| Decimal places | Formatting of every amount on screens and reports |
| Fiscal year start | Period reports built on the fiscal year |
| Phone/email/address | Footer of printed documents and contact information |

## Tax country

At the bottom of the page, a separate card sets the **country and time zone**. This card is not a cosmetic preference:
the standard tax rate on invoices is read from the country profile, not from the tax types list.

| Country | Code | Standard rate |
|---|---|---|
| Saudi Arabia | `SA` | 15% |
| United Arab Emirates | `AE` | 5% |
| Egypt | `EG` | 14% |
| Yemen | `YE` | 0% |

- **Changing the country changes the rate applied** to new documents immediately.
- **The time zone** determines when documents and entries are timestamped; pick the branch's actual zone, not `UTC`.
- A country not configured in the registry falls back to `YE` (zero rate) — the system does not fail, it simply does not charge tax.

<Warning>
**Do not change the tax country after posting invoices.** Posted documents keep their stored tax amounts, but new
invoices will be calculated at the new country's rate, so your reports will show a mix of two rates.
If the change is unavoidable, open a new accounting period and close the previous one. Review
[Tax periods](/en/06-accounting/07-vat-periods) before you proceed.
</Warning>

## Inventory valuation policy

The same page has a card for the valuation policy (`moving_average`, `fifo`, `standard`) with its own save button.
When switching to `fifo` with inventory on hand, the system creates **opening layers** from the current average so the
first sale is priced at a real cost instead of failing. Details are in
[Inventory valuation](/en/07-inventory/04-valuation).

## Workflow

<Steps>
  <Step title="Open the screen">
    Settings ← Company Information. On first use, no logo appears yet.
  </Step>
  <Step title="Upload the logo">
    Choose an image under 2 MB. It displays immediately, but is only saved with the Save button.
  </Step>
  <Step title="Enter the name and tax number">
    The Arabic name is required; the tax number appears on every printed invoice, so verify it.
  </Step>
  <Step title="Choose the default currency">
    The list shows active currency codes only. If it is empty, define currencies first in
    [Branches and currencies](/en/04-settings/02-branches-currencies).
  </Step>
  <Step title="Set the calendar and date format">
    Choose the calendar first; the format options change after it. Dates are always stored in a standard format,
    and the calendar changes display only.
  </Step>
  <Step title="Set decimal places and the fiscal year start">
    2 suits most currencies; use 0 only if all your amounts are whole numbers.
  </Step>
  <Step title="Complete the contact data, then save">
    Phone, email, and address appear in the document footer; some partners reject an invoice without full identity.
  </Step>
  <Step title="Review the tax country and save its card">
    A separate card with its own save button; confirm the rate matches your country's system before the first invoice.
  </Step>
</Steps>

## Important rules

- **Saving is conditional:** nothing is recorded if nothing changed; this prevents empty audit records.
- **The name is required:** attempting to save with an empty name shows an error and nothing is saved.
- **Changing the default currency does not convert old amounts.** It changes the display currency only; previous
  documents keep their currency and exchange rate. So set it correctly from the start.
- **The Hijri calendar is display-only:** it changes neither storage nor calculations.
- **Every save is logged** in the audit log with the user, time, and old/new value.
- **Company isolation:** the data belongs to the active company in your session; switching companies from the top bar
  shows the other company's data.

## Common mistakes

<AccordionGroup>
  <Accordion title="'Logo size exceeds 2 MB'" icon="triangle-exclamation">
    The file is larger than the limit. Compress the image or reduce its dimensions, then upload again. The limit is
    enforced before reading, so a large file is not saved even if its preview appeared.
  </Accordion>
  <Accordion title="The Save button is disabled even though I made an edit" icon="floppy-disk">
    Either the change has not been captured yet, or you restored the value to its original. Change any field again and
    confirm the value differs from what is stored.
  </Accordion>
  <Accordion title="The currency list is empty" icon="coins">
    No active currencies are defined. Create them from Settings ← Currencies, then return here. Until then the field
    stays free text.
  </Accordion>
  <Accordion title="I cannot save at all" icon="lock">
    You are missing `settings.edit`. The button is not shown disabled; it is hidden entirely. Request the permission
    from the system administrator.
  </Accordion>
  <Accordion title="Amounts show two decimals even though I set zero" icon="calculator">
    The value `0` is saved correctly, but it may look "unset" on some older screens. Reload after saving and check the
    page itself before suspecting the setting.
  </Accordion>
</AccordionGroup>

## Tips

- Use a square logo with a white or transparent background — it looks cleaner on invoices.
- If your organization officially uses Hijri, choose Hijri **before** issuing the first invoice so documents stay consistent.
- Verify the tax number character by character; VAT returns are built on it.
- Take a backup right after the first save — the page then becomes a documented safe point. See
  [Backup](/en/04-settings/08-backup-database).

<CardGroup cols={2}>
  <Card title="Branches and Currencies" icon="coins" href="/en/04-settings/02-branches-currencies">
    The default currency is chosen from there, and exchange rates are managed there.
  </Card>
  <Card title="VAT" icon="percent" href="/en/04-settings/03-vat">
    How the country rate turns into a tax amount in the entry.
  </Card>
  <Card title="Tax Jurisdictions" icon="sitemap" href="/en/17-tax-jurisdictions/index">
    Each country's profile: thresholds, rates, and e-invoicing requirements.
  </Card>
  <Card title="Backup" icon="database" href="/en/04-settings/08-backup-database">
    Take a copy after initial setup and before any major change.
  </Card>
</CardGroup>

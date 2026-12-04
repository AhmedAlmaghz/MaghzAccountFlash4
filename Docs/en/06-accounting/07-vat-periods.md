---
title: "Tax Periods and Filing — From Entry Legs, Not Invoice Headers"
sidebarTitle: "Tax Periods and Filing"
description: "Separating input tax 21302 from output tax 21301, the tax period with its three states, and a VAT return computed from posted entries exclusively."
slug: "en/06-accounting/07-vat-periods"
group: "Accounting & Finance"
language: "en"
created: 2026-09-20
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Tax Periods and Filing

![Balance sheet — the tax payable balance within liabilities](../assets/accounting/balance-sheet.png)

<Info>
VAT is not one number on the invoice but **two opposite movements**: what you charge on your sales (output) and what you pay
on your purchases (input). The difference is what you owe the state or what you recover from it. The system separates the
two accounts so the return becomes a direct read, and computes it from **posted entries** alone — because an invoice header
forgets returns, discounts, and adjustments, while the legs do not.
</Info>

- **Setup:** Settings → VAT — `/settings/vat` (includes the return panel)
- **Tax jurisdiction:** the country card in the company data — `/settings/company`
- **Permissions:** `settings.view` to view, `settings.edit` to set the jurisdiction, rate, and periods and to file the return
- **Posting inside an open period:** the source module's posting permission (`sales.post`, `accounting.post` …)

## The two separate accounts

| Account | Nature | Increased by | Decreased by |
|---|---|---|---|
| Output tax `21301` | Liability — credit | Posted sales invoices (credit) | Posted sales returns (debit) |
| Input tax `21302` | Contra account — debit under `213` | Posted purchase invoices (debit) | Posted purchase returns (credit) |

```mermaid
flowchart LR
    subgraph OUT["Output — liability"]
        S["Posted sales invoice"] -->|"credit"| O["21301"]
        SR["Posted sales return"] -->|"debit"| O
    end
    subgraph IN["Input — contra account"]
        P["Posted purchase invoice"] -->|"debit"| I["21302"]
        PR["Posted purchase return"] -->|"credit"| I
    end
    O --> N{"Net output less net input"}
    I --> N
    N -->|"positive"| PAY["Payable to the state"]
    N -->|"negative"| REF["Refundable balance"]
```

**Why the split?** One account mixing what you charge with what you recover makes the final number meaningless
accounting-wise and untraceable for audit. The split turns the return into a read of two lines rather than a recomputation.

## Supported countries — the rate is read from the jurisdiction

| Country | Code | Standard rate | Filing |
|---|---|---|---|
| Saudi Arabia | `SA` | 15% | Monthly or quarterly depending on turnover |
| United Arab Emirates | `AE` | 5% | Monthly |
| Egypt | `EG` | 14% | Monthly |
| Yemen | `YE` | 0% | A genuine zero rate — not an absence |

**The only source of the rate is `tax.country_code`** on the jurisdiction card.

<Warning>
Never assume 15%. The rate is read from the configured country profile, and the tax rate written on a tax type row inside
the settings page **is not applied to invoices**. If you want a different rate, the correct place is the jurisdiction card,
not the type row.
</Warning>

`YE` at 0% is not a code exception — the engine treats it as an ordinary country with a zero rate, so no conditional
branches are scattered through the code. There is a later reason too: if you add another zero-rate country tomorrow, it
works with no change.

---

## The tax period — a three-state lifecycle

| Status | Meaning | What you can do |
|---|---|---|
| **Open** (`open`) | Accepts postings | Normal posting + preparing the return |
| **Closed** (`closed`) | The amendment window has ended | No posting with a date inside it — correct in an open period |
| **Filed** (`filed`) | Its return was submitted to the state | **Final** — a historical reference only |

```mermaid
stateDiagram-v2
    [*] --> open: create the period
    open --> closed: close
    closed --> open: reopen
    closed --> filed: file the return
    filed --> [*]: final, no return
```

The transitions are deliberate: `open → closed`, `closed → open`, and `closed → filed`. **No filing of an open period** —
the return is filed after closing, not before, and `filed` is a terminal station.

<Note>
**Locking happens on posting, not on entry.** Drafts are free at any date. The posting moment runs `assertPeriodOpen` on the
document date, and rejects it if it falls inside a closed or filed period, with a message naming the period boundaries. So
an old draft posted today is subject to the period of **its date**, not today's date.
</Note>

## A tax period is not a fiscal year

These are two independent locks, and they are often confused:

| | Tax period | Fiscal year |
|---|---|---|
| Table | `tax_periods` | `accounting_periods` |
| States | `open` → `closed` → `filed` | `open` → `soft_closed` → `closed` |
| Purpose | A filing window for the state | A books and financial close window |
| Who closes it | Tax settings | Year-end close |
| Entry on close | None — a status only | A `CLS-YYYY` entry may be posted |

Every posting checks **both**: the tax period first, then the fiscal year. One may pass while the other fails — and the
message identifies which lock stopped you.

```mermaid
flowchart TB
    A["Document with a given date"] --> B{"Tax period · tax_periods"}
    B -->|"open"| C{"Fiscal year · accounting_periods"}
    B -->|"closed / filed"| X["Rejected: the tax period is closed"]
    C -->|"open"| Y["Posting allowed"]
    C -->|"soft_closed / closed"| Z["Rejected: the fiscal year is closed"]
```

---

## Numeric example — the June 2026 return (Saudi Arabia, 15%)

Data posted inside the period:

| Movement | Net | Tax |
|---|---:|---:|
| Posted sales | 1,000,000 | 150,000 |
| Sales return | 100,000 | 15,000 |
| Posted purchases | 600,000 | 90,000 |
| Purchase return | 60,000 | 9,000 |

<Steps>
  <Step title="Open the return panel">
    Settings → VAT → the "Return" panel.
  </Step>
  <Step title="Select the period">
    June 2026. The line items are computed from posted entry legs within the period boundaries only.
  </Step>
  <Step title="Review the items">
    Every item is linked to its entries for audit. Do not read any invoice header — read the two accounts.
  </Step>
  <Step title="Close the period">
    "Close period" — it becomes `closed` and rejects any new posting inside June.
  </Step>
  <Step title="File the return">
    "File" — it becomes `filed` and final, and the filing date is stored.
  </Step>
</Steps>

| Item | Account and direction | Amount (YER) |
|---|---|---:|
| Period output | `SUM(credit)` on `21301` | 150,000 |
| Output returns | `SUM(debit)` on `21301` | (15,000) |
| **Net output** | | **135,000** |
| Period input | `SUM(debit)` on `21302` | 90,000 |
| Input returns | `SUM(credit)` on `21302` | (9,000) |
| **Net input** | | **81,000** |
| **Tax payable** | 135,000 − 81,000 | **54,000** |

The final figure is what is paid to the state. Had it been negative, it would be a refundable balance — and the system
shows the classification (`net-payable` or `net-refundable`) explicitly instead of an ambiguous negative sign.

<Warning>
**Do not read `vat_amount` from the invoice header.** That field is wrong in at least three cases: a later return, a
discount added after issuance, and a price adjustment. Posted legs are the only audited truth — and every figure in the
table above is a sum of lines, not a sum of headers.
</Warning>

---

## Where each setting lives

| What you want | The correct place |
|---|---|
| The standard tax rate | The jurisdiction card in company data (`tax.country_code`) |
| The actual posting account | Default Accounts — `default_vat_output` and `default_vat_input` |
| The tax types shown on invoices | Settings → VAT |
| Period boundaries and status | The return panel / tax settings |
| Showing tax on the printed invoice | The invoice display keys in the tax settings |

<Note>
The account field inside a tax type **describes** the type in the interface and reports, but it is **not the posting
source**. Posting reads `default_vat_output` and `default_vat_input` from
[Default Accounts](/en/04-settings/06-default-accounts) exclusively. So always configure the two keys and do not rely on
the tax type alone.
</Note>

## Governing rules

| Rule | Detail |
|---|---|
| The return comes from legs only | The sum of debits/credits on the two tax accounts within the period boundaries — not invoice headers |
| `YE` is zero, not an exception | Treated as a country at a 0% rate, with no conditional branches |
| No filing before closing | `open → filed` is forbidden; the path is `open → closed → filed` |
| `filed` is final | No reopening after filing |
| Drafts do not enter the return | An unposted draft invoice does not exist accounting-wise |
| A late posting dated in the past | Subject to the period of its date, not today's period |

## Common errors

| Message / observation | Cause | Fix |
|---|---|---|
| "The tax period is closed/filed" | The posting date falls inside `closed`/`filed` | Post with a date in an open period, or reopen the period with an authorised permission |
| The return disagrees with your invoice-based expectation | Drafts, or later returns not included in the expectation | Compare against the entry legs line by line — drafts do not enter |
| An unexpected rate on an invoice | The configured jurisdiction is not what you think | Check `tax.country_code` in the company data |
| The return is zero despite sales | The sales are unposted drafts | Post the invoices, then recompute |
| "Transition not allowed" | Trying to file an open period | Close the period first, then file |
| A negative balance instead of a refund | No — the system classifies it as `net-refundable` | Read the item classification, not the sign |

<AccordionGroup>
  <Accordion title="Why can't I edit a filed period?" icon="lock">
    Because the return was submitted to the state on specific figures. Editing the period after filing means what was sent
    differs from your books — which is exactly what audit uncovers. Any difference is corrected in a later period with an
    adjustment entry and a reference to the original period.
  </Accordion>

  <Accordion title="A period is closed but has no return — is that possible?" icon="triangle-exclamation">
    Yes, and it is a legitimate state: the accountant closed the month for review before the actual filing. The difference is
    that `closed` is reopenable while `filed` is not. So it is advisable to close first, then file after reviewing the figures.
  </Accordion>

  <Accordion title="Zero-rated sales — do they appear in the return?" icon="percent">
    The entry is posted to `21301` at zero and so does not change net output. But the movement itself appears in sales and
    counts toward the registration thresholds. The tax return does not need a separate line for zero-rated sales in this
    interface.
  </Accordion>

  <Accordion title="How do I confirm the return matches the books?" icon="calculator">
    Print the return draft, then open the ledger for `21301` for the same period as the return. Total credit minus debit
    must equal "net output" in the return. Repeat with `21302` for input. If they differ, an entry is dated outside the
    period boundaries, or a draft was never posted.
  </Accordion>

  <Accordion title="What is the relationship between the tax period and the audit log?" icon="magnifying-glass">
    Every status transition (`open`/`closed`/`filed`) and every change to a jurisdiction or a rate is recorded in
    `audit_logs` with the user and the time. So you can prove who closed the period and when — which is what an auditor asks
    for when disputing a return figure.
  </Accordion>
</AccordionGroup>

## Tips

- **Close every period as soon as its return is filed** — an open period left behind is an invitation to an error dated in the past.
- **Before closing, print the return draft** and compare net output with the total posted sales tax for the period.
- **Changed your country? Update the jurisdiction before any new invoice** — posted invoices are not repriced retrospectively.
- **Watch `21302` before the period ends** — unposted input means a tax payable higher than reality.
- **Do not rely on the invoices report alone** for the return; rely on the two accounts and the entries.

<CardGroup cols={2}>
  <Card title="Financial Controls" icon="shield" href="/en/06-accounting/05-financial-controls">
    The three gates and why the tax period is checked before every posting.
  </Card>
  <Card title="Tax Settings" icon="percent" href="/en/04-settings/03-vat">
    Tax types, the jurisdiction rate, and the display keys on the printed invoice.
  </Card>
  <Card title="Tax Jurisdictions" icon="building" href="/en/17-tax-jurisdictions/index">
    Each country's profile: the rate, registration thresholds, and e-invoicing requirements.
  </Card>
  <Card title="Default Accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    Where `default_vat_output` and `default_vat_input` are actually linked.
  </Card>
</CardGroup>

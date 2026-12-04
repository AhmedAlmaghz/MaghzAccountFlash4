---
title: "Tax Jurisdictions"
sidebarTitle: "Tax Jurisdictions"
description: "One profile per country — rate, threshold, filing, and e-invoicing — and the company's country is the single source of the rate applied to its documents."
slug: "en/17-tax-jurisdictions/index"
group: "Tax Jurisdictions"
language: "en"
created: 2026-09-20
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Tax Jurisdictions

![The tax jurisdiction card in the company profile](../assets/settings/vat.png)

<Info>
In this system, tax is **data, not code**. Each country has its own profile carrying its rate, threshold,
filing rules, and e-invoicing requirements. The engine itself is neutral: it reads the profile and
applies what it finds. A legislative change therefore means editing one country file — not rewriting the
system, and not waiting for a release to change a rate.
</Info>

- **Configuration:** Settings ← Company ← the **Tax jurisdiction** card
- **Key:** `tax.country_code`
- **Full documentation per country:** `src/modules/tax/countries/`

---

## How the rate is determined

```mermaid
flowchart LR
    A["Jurisdiction card — tax.country_code"] --> B["Country registry — registry.ts"]
    B --> C{"Supported country?"}
    C -->|SA| D["15%"]
    C -->|AE| E["5%"]
    C -->|EG| F["14%"]
    C -->|YE| G["0%"]
    C -->|Unknown| G2["YE fallback — no tax"]
    D --> H["Create the document"]
    E --> H
    F --> H
    G --> H
    G2 --> H
    H --> I["validateDocument at posting"]
```

<Note>
An unknown country does not break the system — it is treated as the zero-rated Yemeni profile as a
fallback. That is defensive design, but it also means a typo in the code (`SA` typed as `SAA`) shows up
not as a failure but as a silent zero tax.
</Note>

---

## Permissions

| Action | Permission |
|---|---|
| View the jurisdiction card and country profiles | `settings.view` |
| Change the country (`tax.country_code`) | `settings.edit` |
| Automatic document validation (`validateDocument`) | Runs automatically at posting — no separate permission |

<Warning>
Changing the country does not reprice posted documents retroactively. Old invoices keep their rate and
their entries. The change applies to new documents from the moment of saving — and that is what protects
the books from unrecorded legislative churn.
</Warning>

---

## Supported countries

| Country | Code | Rate | Mandatory registration | Filing | E-invoicing |
|---|---|---:|---|---|---|
| Saudi Arabia | `SA` | 15% | 375,000 SAR (voluntary 187,500) | Monthly above 40 million annual supplies, otherwise quarterly | Mandatory (ZATCA) in two phases: generation, then integration |
| UAE | `AE` | 5% | 375,000 AED (voluntary 187,500) | Quarterly (monthly for large taxpayers) | Announced (Peppol) — not mandatory at time of writing |
| Egypt | `EG` | 14% + schedule tax | 500,000 EGP | Monthly | Mandatory through the ETA portal (digital signature + item coding) |
| Yemen | `YE` | 0% (a true zero) | No registration regime | No filing | None |

### Saudi Arabia (`SA` — Asia/Riyadh)

The rate has been 15% since July 2020. **Zero-rated**: exports outside the Gulf, international
transport, qualifying medicines and medical equipment, and investment gold, silver, and platinum.
**Exempt**: financial services, residential leasing, qualifying healthcare, and qualifying private
education.

Document requirements: the seller's VAT number, a timestamp, a tax breakdown, and a sequential counter.
Simplified (B2C) invoices require a QR code, and tax (B2B) invoices require the buyer's VAT number.

Validation rejects: `missing-seller-vat-number`, `missing-invoice-timestamp`, `non-positive-total`, and
`vat-not-15pct-of-net` when the tolerance of **0.02** is exceeded.

### UAE (`AE` — Asia/Dubai)

The rate has been 5% since January 2018. **Zero-rated**: exports, international transport, investment
gold, new residential property (three years), and qualifying education and healthcare. **Exempt**:
financial services, residential property (resale and leasing), and local passenger transport.

A 15-digit TRN is mandatory on tax invoices. Validation: `missing-seller-trn`,
`missing-invoice-timestamp`, `non-positive-total`, `vat-not-5pct-of-net` (tolerance 0.02).

### Egypt (`EG` — Africa/Cairo)

The rate is 14%, with a reduced **5%** for a defined band (production machinery and equipment).
**Zero-rated**: exports, and free-zone goods and inputs under conditions. **Exempt**: the exempt goods
list (57 groups), financial services, education, and health.

ETA portal invoicing is mandatory with a digital signature, item coding (GS1/EGS), and an invoice UUID.
Schedule tax is handled as an additional tax line, and withholding tax (1%/3%/5%) sits outside the VAT
return.

### Yemen (`YE` — Asia/Aden)

There is no VAT regime. Documents are tax-free by default, and the profile carries a zero rate and an
empty filing list. Any tax recorded on a document under this profile is flagged as
`vat-charged-under-zero-rate-profile` — **zero is a real rate, not an absence**.

---

## Configuration walkthrough — a numeric example

Setting up a Saudi company, then issuing an invoice:

<Steps>
  <Step title="Open the jurisdiction card">
    Settings ← Company ← the tax jurisdictions card.
  </Step>
  <Step title="Choose the country">
    Select `SA`. The card shows live: 15%, a 375,000 SAR threshold, mandatory e-invoicing.
  </Step>
  <Step title="Save">
    `tax.country_code = SA` is written and the change is recorded in the audit log.
  </Step>
  <Step title="Issue an invoice">
    A sales invoice for 100,000 plus tax. The system computes **15,000** — from the country profile, not
    from a fixed number in the code.
  </Step>
  <Step title="Post and inspect">
    At posting, `validateDocument` runs and rejects the document if the VAT number is missing or the rate
    differs by more than 0.02.
  </Step>
</Steps>

| Amount before tax | Country | Tax | Total |
|---|---:|---:|---:|
| 100,000 | `SA` 15% | 15,000 | 115,000 |
| 100,000 | `AE` 5% | 5,000 | 105,000 |
| 100,000 | `EG` 14% | 14,000 | 114,000 |
| 100,000 | `YE` 0% | 0 | 100,000 |

---

## Key rules

| Rule | Detail |
|---|---|
| Law is data, not code | A legislative update means editing the country profile and its tests; the engine is untouched |
| `YE` is zero-rated, not an exception | The engine knows no "no tax" special case — a zero profile like any other |
| A missing country is a question, not an assumption | Never default to 15%; ask for the country before any tax posting |
| Validation runs at posting | `validateDocument` checks the VAT number, the date, the total, and the rate before acceptance |
| A 0.02 tolerance | A difference under two halalas is accepted — it allows decimal rounding without rejecting a sound document |

<Note>
One company carries **one jurisdiction**. If you operate in Yemen and Saudi Arabia together, create a
separate company for each jurisdiction. A single invoice cannot carry two rates, and a single company
cannot be assessed under two laws.
</Note>

---

## Common errors

| Message | Cause | Fix |
|---|---|---|
| `missing-seller-vat-number` / `missing-seller-trn` | No seller VAT number in the company profile | Enter the number on the company card |
| `vat-not-15pct-of-net` (or 5% or 14%) | Manual tax that does not match the country rate | Let the system compute it, or correct the net |
| `vat-charged-under-zero-rate-profile` | Tax on a document while your company is Yemeni | Zero the tax — Yemen has no VAT |
| `missing-invoice-timestamp` | No date on the document | Enter the invoice date; it is mandatory in every jurisdiction |
| `non-positive-total` | A zero or negative total | Review the quantities and prices |
| An unexpected rate on a new invoice | The configured country is not what you think | Check `tax.country_code` on the jurisdiction card |

<AccordionGroup>
  <Accordion title="Why is an invoice not rejected for a small tax difference?" icon="calculator">
    Because decimal rounding can produce a difference the size of a halala. The 0.02 tolerance allows
    that rounding and rejects anything beyond it — which is a real rate error.
  </Accordion>

  <Accordion title="Is tax applied to an invoice whatever currency it is issued in?" icon="coins">
    The rate follows **the company's country**, not the invoice's currency. A dollar invoice from a Saudi
    company carries 15%, and the tax amount is converted with the document into the base currency.
  </Accordion>

  <Accordion title="What happens if the country is unknown?" icon="triangle-exclamation">
    The registry falls back to the Yemeni profile (zero tax). That prevents a failure but hides the
    error — check the code against the correct two letters `SA`/`AE`/`EG`/`YE`.
  </Accordion>

  <Accordion title="Does changing the country recalculate old invoices?" icon="clock-rotate-left">
    No. Posted documents keep their rate and their entries. That preserves the integrity of historical
    books and makes the change a conscious decision rather than an unintended retroactive effect.
  </Accordion>
</AccordionGroup>

---

## Tips

- **Record your tax number from day one** — it appears on every tax invoice and e-invoicing document.
- **Review your country profile's notes** (exemptions and zero-rating) before classifying items — a wrong
  classification is wrong tax on every invoice.
- **Test a sample invoice** after any jurisdiction change, and inspect `validateDocument` in the error log.
- **Do not rely on a default rate** — the system assumes nothing; whoever sets the country owns the decision.
- **Document the reason for a country change** in the audit log before saving — the change itself may be
  questioned later.

---

<CardGroup cols={2}>
  <Card title="Tax settings" icon="percent" href="/en/04-settings/03-vat">
    Tax types and rates at the line and header level.
  </Card>
  <Card title="Tax periods" icon="clock-rotate-left" href="/en/06-accounting/07-vat-periods">
    Generating the monthly or quarterly return according to the jurisdiction's frequency.
  </Card>
  <Card title="Company profile" icon="building" href="/en/04-settings/01-company">
    The tax number and country — the source `validateDocument` reads from.
  </Card>
  <Card title="Multi-currency" icon="coins" href="/en/16-multicurrency/index">
    How tax is converted with the document into the base currency.
  </Card>
</CardGroup>

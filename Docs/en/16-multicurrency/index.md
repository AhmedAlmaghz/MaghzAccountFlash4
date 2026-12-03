---
title: "Multi-Currency"
sidebarTitle: "Multi-Currency"
description: "Working in more than one currency: defining currencies and rates, using them in invoices and vouchers, and reading them consolidated in the base currency in reports."
slug: "en/16-multicurrency/index"
group: "Multi-Currency"
language: "en"
created: 2026-09-12
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Multi-Currency

![Currency management and exchange rates](../assets/settings/currencies.png)

<Info>
The system separates **the currency you trade in** from **the currency the books are kept in**. You
issue an invoice in dollars, print and display it in dollars, but its accounting entry posts in the base
currency (YER by default). That separation is what makes reports addable: summing 100 dollars with
200,000 riyals means nothing, but summing their equivalents means a great deal.
</Info>

- **Currency management:** Sidebar ← Settings ← Currencies (`/settings/currencies`)
- **Use:** Every invoice and voucher screen (sales, purchases, receipts, payments)
- **Permissions:** Management under `settings.view` and `settings.edit`; use under the module permissions (`sales.*`, `purchases.*`, `accounting.*`)

---

## The foreign document path

```mermaid
flowchart LR
    A["Currency setup — USD = 1500"] --> B["Invoice in 100 USD"]
    B --> C{"Select the currency"}
    C --> D["Rate pulled automatically"]
    D --> E["Live equivalent preview"]
    E --> F["Save — the server computes basic_amount"]
    F --> G["Entry in the base currency"]
    G --> H["Reports consolidated in base"]
    F --> I["The document displays in dollars"]
```

<Note>
The rate is pulled automatically when you select a currency, but it is **editable** at creation time.
The edit is deliberate: you may have a rate agreed with a particular customer. The accounting
equivalent, however, is always computed on the server, so it never depends on a value in the browser.
</Note>

---

## Currency management

Everything about adding and editing is documented in [Branches and currencies](/en/04-settings/02-branches-currencies). In summary:

| Element | Rule |
|---|---|
| Code | 3 Latin characters, mandatory (`YER`, `USD`, `SAR`) |
| Exchange rate | How much of the base equals one unit of the currency: `rate(USD) = 1500` means 1 dollar = 1500 riyals |
| Base currency | Marked with the star; its rate is always 1, and it cannot be deleted |
| Enabled | Disabled currencies do not appear in document lists |

<Warning>
Enter the rate in the correct direction: **how much of the base per foreign unit**. Entering `0.00067`
instead of `1500` inverts every number. If an equivalent looks strange or zero, check this first.
</Warning>

---

## The conversion rule

```text
Converted value = Value × source rate ÷ target rate
```

With YER as base, `USD = 1500`, and `SAR = 400`:

| From → to | Calculation | Result |
|---|---|---|
| 100 USD → YER | 100 × 1500 ÷ 1 | 150,000 YER |
| 2,000 SAR → YER | 2000 × 400 ÷ 1 | 800,000 YER |
| 375 SAR → USD | 375 × 400 ÷ 1500 | 100 USD |

---

## In invoice and voucher forms

Three fields side by side in the form header:

| Field | Function |
|---|---|
| **Currency** | A list of active currencies indexed by code; changing it pulls its saved rate immediately |
| **Exchange rate** | Manually editable to a precision of 0.0001 |
| **Base equivalent** | A live, read-only display that updates with every change to the amount or the rate |

### A full worked example

| Item | Value |
|---|---|
| Amount on the invoice | 100 USD |
| Rate pulled | 1500 |
| **Base equivalent** | `100 × 1500 ÷ 1 = 150,000 YER` |

If you change the rate to 1600 before saving, the live read becomes `160,000 YER` immediately — and the
new value is saved, not the old one.

### What is stored on save

| Stored | Note |
|---|---|
| Currency code (USD) | The selected currency |
| The rate at creation time | Stays historical even if the rate changes in settings later |
| Base equivalent | **Computed on the server** at save — no reliance on browser rounding |

After saving, the invoice page shows the base equivalent next to the original total, and the currency
column in the invoice table carries a small badge when it differs from the base.

---

## Multi-currency reports

Financial reports (sales analysis, profit analysis, and others) show a **currency breakdown card**
beneath the totals:

| Column | Content |
|---|---|
| Currency | The code with its symbol (`USD $`) |
| Amount | The sum of documents in that currency, formatted with its symbol |
| Base equivalent | The same amount converted at its stored rate (shown when multiple currencies exist) |
| Share % | The currency's portion of the base total, with a progress bar |

Additional elements:

| Element | When it appears |
|---|---|
| A "Multi-currency" badge (amber) | If the period contains two or more currencies |
| A "Total in base" row | In the card footer when multiple currencies exist |

**Example**: a period containing a 100 USD invoice at 1500 and a 200,000 YER invoice:

| Currency | Amount | Base equivalent | Share |
|---|---|---|---|
| YER | 200,000 | 200,000 | 57% |
| USD | 100 | 150,000 | 43% |
| **Total in base** | | **350,000 YER** | 100% |

<Warning>
A party's raw balance (`balance` on the customer record) adds different currencies numerically — it is
**a quick indicator, not an accounting figure**. The authoritative number is the ledger balance in the
base currency, or the aging statement computed in base. Never settle with a customer on a mixed-currency
raw balance.
</Warning>

---

## Currency handling by document

| Document | What it captures from the currency |
|---|---|
| Sales invoice | Currency, rate, and equivalent at creation |
| Purchase invoice | The same — the purchase cost is booked in base |
| Receipt voucher | Currency and rate at the moment of collection |
| Payment voucher | Currency and rate at the moment of payment |
| Financial reports | Always consolidated in base |

---

## Exchange differences and revaluation

The difference between the invoice rate and the collection rate is a **realized** difference posted as
its own entry, and the valuation of open balances at period end is an **unrealized** difference driven
by the `last_reval_rate` anchor. The full detail with numeric examples is in
[Exchange differences and revaluation](/en/16-multicurrency/02-fx-revaluation).

<Note>
The two rules differ: an invoice **accrues at its own rate** always, and revaluation is **incremental**
against an anchor. Mixing the two is the most common cause of doubled exchange differences in the books.
</Note>

---

## Step-by-step workflow

<Steps>
  <Step title="Define your currencies">
    Settings ← Currencies ← add USD at 1500 and SAR at 400, and enable what you need.
  </Step>
  <Step title="Update rates daily">
    Edit the rate whenever it changes — new documents pull the new rate automatically.
  </Step>
  <Step title="Issue an invoice in a foreign currency">
    Sales ← Invoices ← New invoice ← select USD ← watch the live equivalent.
  </Step>
  <Step title="Collect in the same currency">
    From the receipt voucher, select the currency and the agreed rate; the equivalent is computed on
    the server and deducted from the balance.
  </Step>
  <Step title="Read the reports">
    Reports hub ← Sales analysis ← review the currency breakdown card and the total in base.
  </Step>
</Steps>

---

## Common errors

| Situation | Cause | Fix |
|---|---|---|
| The currency does not appear on the invoice | It is not enabled | Enable it in Settings ← Currencies |
| The equivalent is zero or strange | The rate is zero or entered inverted | Fix the rate: 1 USD = 1500 YER, not 0.00067 |
| An old invoice does not change after a rate update | The rate is stored historically — by design | Edit that invoice if you want a rate specific to it |
| The breakdown card has no base equivalent | Only one currency in the period | The detailed columns appear with multiple currencies |
| The total does not equal the sum of my invoices | Some are in different currencies and the total is in base | Read the breakdown: each currency with its equivalent, then the total |
| I cannot edit the rate on an old voucher | The rate is fixed at creation | Create a new voucher at the current rate |

<AccordionGroup>
  <Accordion title="Why is the equivalent computed on the server, not in the browser?" icon="database">
    Because floating-point rounding differs between browser and server. Server-side computation
    guarantees every user sees the same number in the same report — otherwise total revenue would
    differ between two machines.
  </Accordion>

  <Accordion title="Can the base currency be changed?" icon="coins">
    It is set with the star on the currencies page. Changing it after movement exists is a major
    accounting decision: it reprices every balance. Set it before you start trading, not after a year of
    invoices.
  </Accordion>

  <Accordion title="Where do exchange differences appear in the financial statements?" icon="chart-line">
    On the exchange differences account `52902` — credit for gains, debit for losses. It appears in the
    income statement under other items, not in operating revenue.
  </Accordion>

  <Accordion title="Does a rate change affect aging statements?" icon="filter">
    Aging statements are built in base at each document's own rate, so they do not change with the
    current rate. Revaluation is what restates an open balance at the period-end rate.
  </Accordion>
</AccordionGroup>

---

## Tips

- **Update rates at the start of the working day** — a minute that keeps every document of the day accurate.
- **Leave the pulled rate alone** unless you have an actual price agreement with the other party.
- **Watch the multi-currency badge**: its presence means part of your revenue is exposed to rate
  movement between invoice and collection.
- **Revalue at month end, before closing the tax period** — not after the close.
- **Never fix an exchange difference by editing a posted invoice's rate** — the `-FX` entry is the
  correct tool.

---

<CardGroup cols={2}>
  <Card title="Exchange differences and revaluation" icon="arrows-rotate" href="/en/16-multicurrency/02-fx-revaluation">
    Realized and unrealized differences, and the anchor that prevents duplication.
  </Card>
  <Card title="Branches and currencies" icon="building" href="/en/04-settings/02-branches-currencies">
    The fields on the currency screen and the rule that the base cannot be deleted.
  </Card>
  <Card title="Tax settings" icon="percent" href="/en/04-settings/03-vat">
    Tax is computed in the document's own currency and converted with it.
  </Card>
  <Card title="Tax jurisdictions" icon="sitemap" href="/en/17-tax-jurisdictions/index">
    The rate follows the company's country, not the invoice's currency.
  </Card>
</CardGroup>

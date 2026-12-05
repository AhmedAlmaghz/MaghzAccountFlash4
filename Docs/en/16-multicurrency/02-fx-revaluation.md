---
title: "Exchange Differences and Revaluation"
sidebarTitle: "FX Differences and Revaluation"
description: "The invoice accrues at its own rate and the ledger runs in base: realized differences on collection and unrealized ones at period end, with an anchor that prevents duplication."
slug: "en/16-multicurrency/02-fx-revaluation"
group: "Multi-Currency"
language: "en"
created: 2026-09-20
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Exchange Differences and Revaluation

<Info>
The governing rule: **the document in its own currency, the ledger in base**. A dollar invoice is
displayed and printed in dollars, but its entry posts in Yemeni riyals. When the rate changes between
the invoice and the settlement, a **difference** appears that must land in a defined place: the exchange
differences account. This page explains both types — realized and unrealized — and how the system
prevents counting the difference twice.
</Info>

- **Running revaluation:** Settings ← Currencies ← the revaluation section (date + Run)
- **Reference page:** `/settings/currencies`
- **Standard:** IAS 21 — the effects of changes in foreign exchange rates

---

## Entity model

```mermaid
erDiagram
    INVOICE ||--o{ PAYMENT_APPLICATION : "settled by vouchers"
    INVOICE {
        numeric total_amount
        numeric exchange_rate
        numeric base_currency_amount
        numeric last_reval_rate
        numeric base_paid
    }
    PAYMENT_APPLICATION {
        numeric applied_amount
        numeric invoice_rate
        numeric base_applied
    }
    FX_ENTRY ||--|| INVOICE : "restates its balance"
    FX_ENTRY {
        text reference
        numeric diff_base
        text kind
    }
    GL_52902 ||--o{ FX_ENTRY : "receives the difference"
    GL_52902 {
        numeric debit_loss
        numeric credit_gain
    }
```

<Note>
`last_reval_rate` is the anchor. Every revaluation run stamps its rate there, so the next run computes
**only the incremental movement** since the last rate — not the full gap from the invoice rate again.
Without that anchor, differences double with every run.
</Note>

---

## Permissions

| Action | Permission |
|---|---|
| View currencies and rates | `settings.view` |
| Edit exchange rates | `settings.edit` |
| Run revaluation (generates an entry) | `accounting.post` |
| Post a foreign document (base computed automatically) | The posting permission of the source module |

<Warning>
Revaluation creates a real accounting entry. Holding `settings.edit` alone is not enough to run it —
it requires `accounting.post`, because the effect is accounting, not configuration. The separation is
deliberate.
</Warning>

---

## How amounts are computed

Every foreign document carries three numbers:

| Field | Meaning |
|---|---|
| `total_amount` | The document total in its own currency |
| `exchange_rate` | The rate at creation time |
| `base_currency_amount` | The base equivalent, **computed on the server** |

The `splitBaseTotal` routine guarantees that: base subtotal + base tax = **the base total exactly**,
with rounding fractions loaded onto the subtotal. Reports aggregate in base through `COALESCE(base, doc)`,
because adding dollar and riyal amounts together is a meaningless number.

---

## Realized differences

They appear when **a voucher is applied to an invoice at two different rates**. The invoice accrues at
its own rate, and the voucher pays at its own.

**Example:** invoice `INV-0007` for 1,000 dollars at **1,500** (base due 1,500,000). The customer later
pays when the rate is **1,600**, sending 1,000 dollars = 1,600,000 in base.

1. The voucher applies to the invoice **at the invoice rate** (1,500), so the due is fully consumed:
   `base_paid += applied × invoice rate`.
2. The 100,000 difference is an exchange gain (we received more base value than we booked), posted as a
   separate entry with reference `-FX`:

| Account | Debit (YER) | Credit (YER) |
|---|---|---|
| Accounts receivable (difference adjustment) | 100,000 | |
| Exchange differences `52902` (gain) | | 100,000 |

<Note>
The direction follows the sign automatically: receiving **less** value than booked is a loss (debit
`52902` / credit receivables), and receiving **more** is a gain (debit receivables / credit `52902`). Do
not work out the direction by hand.
</Note>

Two guards prevent mistakes:

- **Currency match**: a dollar voucher against a dollar invoice. Settling across currencies needs an
  explicit payment voucher.
- **Outstanding cap**: the applied amount never exceeds the remainder; the excess is an on-account
  payment, not an application.

---

## Periodic revaluation

It restates the value of **open balances** at the period-end rate, and the difference is not yet realized.

**Example:** an open invoice `INV-U` for 1,000 dollars, 800 dollars still due, invoice rate 1,500, and
today's rate 1,700.

```mermaid
flowchart LR
    A["Open invoice — 800 USD @ 1500"] --> B["Choose the valuation date"]
    B --> C{"Valuated before?"}
    C -->|No| D["Difference = (1700−1500) × 800"]
    C -->|Yes, same rate| E["No-op — no entry"]
    D --> F["Entry FX-20260930"]
    F --> G["Stamp last_reval_rate = 1700"]
    G --> H["The next run measures from 1700"]
```

<Steps>
  <Step title="Choose the valuation date">
    Usually month end — for example `2026-09-30` — from the revaluation section on the currencies page.
  </Step>
  <Step title="Click Run">
    **One aggregate entry** with reference `FX-20260930` posts the incremental movement only.
  </Step>
  <Step title="Inspect the result">
    Every invoice is stamped with `last_reval_rate = 1700`, and skipped invoices (base currency or no
    rate) are listed.
  </Step>
  <Step title="Run again to confirm">
    A second run for the same date is a **no-op** — no new entry. That is the proof the anchor is sound.
  </Step>
</Steps>

### The account used

| Account | Role |
|---|---|
| Exchange differences `52902` | Realized and unrealized differences together: gains on the credit side, losses on the debit side |

<Warning>
Revaluation works on the **open balance**, not the total. A fully paid invoice does not enter the
valuation — it has no balance to restate. If the result shows zero entries, first confirm there are open
balances in foreign currencies.
</Warning>

---

## Key rules

| Rule | Detail |
|---|---|
| The invoice accrues at its own rate | `base_paid` always uses the invoice rate; the difference is a separate `-FX` entry, never a change to the due |
| Revaluation is incremental against an anchor | `last_reval_rate` is stamped on every run — revaluation without an anchor doubles the differences |
| Convert at aggregation, not at display | Conversion happens inside SQL itself; an extra display-side conversion would double-count in the currency breakdown |
| Raw party balances are mixed | The `balance` column adds currencies together; precision lives in the ledger (base) and the aging statements (base) |

---

## Common errors

| Message | Cause | Fix |
|---|---|---|
| "Voucher currency differs from invoice currency" | A dollar voucher linked to a riyal invoice | Settle in the invoice currency, or create a separate payment voucher for the difference |
| "Applied amount exceeds the outstanding" | A payment above the remainder | Reduce the applied amount to the remainder and leave the excess on account |
| Revaluation created no entries | All invoices are in base or already valued at the same rate | Normal — a second run is a no-op by design |
| The `52902` balance does not match my expectation | The sign direction (gain or loss) | Debit = losses, credit = gains — read the entry, not the total |
| A doubled exchange difference in the books | Editing a posted invoice's rate instead of using an `-FX` entry | Do not edit the rate; use the adjustment entry |

<AccordionGroup>
  <Accordion title="Why are base-currency invoices not revalued?" icon="coins">
    Because their rate is always 1, so no difference can arise. They are skipped explicitly and listed
    in the run result — silence about the skip would suggest they were checked and assessed at zero.
  </Accordion>

  <Accordion title="Can revaluation be backdated?" icon="clock-rotate-left">
    The date is selectable, but the anchor works in the order runs happen, not the order of the dates.
    Valuing an old date after a more recent one produces a nonsensical result. Value periods in sequence.
  </Accordion>

  <Accordion title="What if a run is interrupted midway?" icon="triangle-exclamation">
    The aggregate entry either posts completely or not at all — no partial entries. The invoice stamp is
    written together with the posting. Run again after checking; stamped invoices are unaffected.
  </Accordion>

  <Accordion title="Does the realized difference appear in the profit report?" icon="chart-line">
    Yes, through account `52902` in the income statement. But it is not operating profit — it is a
    currency effect. Separate it mentally when you analyse the operating margin.
  </Accordion>
</AccordionGroup>

---

## Tips

- **Revalue at the end of every month, before closing the tax period** — the differences belong to the
  period result, not after it.
- **Do not edit a posted invoice's rate** to handle a difference — the `-FX` entry is the tool.
- **Review `52902` after every revaluation**: debit = losses, credit = the period's gains.
- **Run the revaluation twice** to verify the no-op; a second entry means the anchor is faulty.
- **Keep the run report** — it lists the skipped invoices and why, and is a reference during audit.

---

<CardGroup cols={2}>
  <Card title="Multi-currency" icon="coins" href="/en/16-multicurrency/index">
    Defining currencies and rates, and conversion in invoices and reports.
  </Card>
  <Card title="Default accounts" icon="gear" href="/en/04-settings/06-default-accounts">
    Binding `default_exchange_difference` to the exchange account in the engine.
  </Card>
  <Card title="Tax periods" icon="clock-rotate-left" href="/en/06-accounting/07-vat-periods">
    The close that revaluation must come before.
  </Card>
  <Card title="Journal entries" icon="file-invoice" href="/en/06-accounting/02-journal-entries">
    How to read the difference entry and its `FX-` reference in the journal.
  </Card>
</CardGroup>

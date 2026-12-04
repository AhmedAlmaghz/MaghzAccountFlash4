---
title: "Journal Entries — Double Entry in a Single Editor"
sidebarTitle: "Journal Entries"
description: "The manual entry editor: balanced debit and credit lines, live totals, a balance check with 0.01 tolerance, and atomic posting that never leaves a half-saved entry."
slug: "en/06-accounting/02-journal-entries"
group: "Accounting & Finance"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Journal Entries — Double Entry in a Single Editor

![Journal entries list — status, reference, description, and amount](../assets/accounting/journal-entries.png)

<Info>
This is the screen where you enter what the system does not generate: a bank reconciliation, a depreciation charge, an error
correction, an opening entry, an accrual with no invoice behind it. It is also where the accountant **explains** a figure
in the books instead of accepting it from another module. The rule governing the whole page: one entry, equal sides, and
no financial effect before posting.
</Info>

- **Location:** Sidebar → Accounting → Journal Entries
- **Route:** `/accounting/journal` — and the editor `/accounting/journal/new`
- **Permissions:** `accounting.view` to view, `accounting.create` to create, `accounting.edit` / `accounting.delete` on drafts, `accounting.post` to post
- **Numbering:** the entry number is generated from the `journal_voucher` sequence in the form `JV-0000001`

<Tip>
Journal entry numbers are separate from invoice and voucher numbers. Do not try to make them match — every document has its
own sequence under Settings → Sequences. The `JV-` reference is what you build searches and audits on later.
</Tip>

---

## How a document becomes an effect in the books

A posted entry is the only link between input and reports. The diagram applies literally to every document in the system —
invoice, voucher, payroll run:

```mermaid
flowchart LR
    A["Line entry · draft"] --> B{"Debit = Credit?"}
    B -->|"No"| C["Save draft only · button disabled + difference shown"]
    C --> A
    B -->|"Yes"| D["Post · accounting.post"]
    D --> E["Tax period check · assertPeriodOpen"]
    E --> F["Fiscal year check · assertAccountingPeriodOpen"]
    F --> G["Atomic status flip · AND status = 'draft'"]
    G --> H["journal_entries · general ledger"]
    H --> I["Trial balance"]
    I --> J["Income statement · balance sheet · cash flow"]
```

The critical step is `G`: the flip is conditional on the status still being `draft`, so a concurrent double post produces
zero affected rows and is reported as an explicit error, not a silent success.

## The entry lifecycle

| Status | Accounting meaning | What you can do |
|---|---|---|
| **Draft** (`draft`) | No effect — absent from every report | Edit, delete, post, print |
| **Posted** (`posted`) | Full effect on balances and reports | Read, print, **reverse** only |
| **Cancelled** (`cancelled`) | A draft discarded before posting | Read only |

<Warning>
**Posting is what creates the entry, not saving.** An entry saved as a draft does not appear in the trial balance, the
ledger, or any statement — no matter its amount. Accumulated drafts are the biggest cause of a "does not match reality"
report at month end.
</Warning>

---

## The list: what you see and how to filter

The entries table shows the date, reference (`JV-…`), description, amount, a coloured status badge, the creating user, and
action buttons. The standard `DynamicTable` tools work on it: hide/show columns, per-column sorting, per-column filtering,
and saved preferences.

- **Status filter:** Draft / Posted / All — review the "Draft" tab daily.
- **Detail view:** a dialog showing the full entry header and its lines (account, debit, credit, note) plus the totals.
- **Print:** an entry document with the company logo and details, currency symbol, account names, and notes.
- **"My documents only":** for holders of `accounting.own`, the list filters to the user's own entries.

<Note>
The print button fetches lines from the server when they are not loaded in memory, so a page never shows totals without
details. If you see a document with missing lines, reopen "Detail view" first.
</Note>

![Detailed journals — every journal line with account, debit, credit, and reference](../assets/reports/journal-detailed.png)

## The new entry editor

![Journal entry editor — multiple lines and live totals](../assets/accounting/journal-entry-editor.png)

Press **"New entry"** and you get a full page, not a modal. Fields:

| Field | Behaviour |
|---|---|
| Date | Starts at today's date — change it if the entry belongs to an earlier date |
| Reference | Filled automatically from the sequence (`JV-0000007`) before you save, and stays editable |
| Description | A general description of the entry — this is what appears in the ledger |
| Lines | A grid that starts with **two empty lines**: account, debit, credit, note per line |

**Live totals** below the grid show total debit, total credit, and either a balanced badge or the difference amount. Typing
into a debit cell zeroes the credit cell on the same line and vice versa — a line cannot be both debit and credit.

### The balance condition — the governing rule

| Condition | Result |
|---|---|
| Total debit = total credit, and the amount > 0 | "Post entry" is available |
| A difference greater than **0.01** | The button is disabled + an "Unbalanced" badge with "Difference: …" |
| Total is zero or all lines are empty | The button is disabled — no entry without an amount |
| A line with no account selected | Explicit rejection before any submission: "An account must be selected for every line" |

The `0.01` tolerance exists to absorb decimal rounding, not to excuse a real error. A difference of 50 riyals is rejected
the same way a difference of 50,000 is.

---

## The equation as it appears in a sale entry

A sale of goods for **15,000** with 15% VAT (**2,250**) on account. The two sides always match; if they differed, posting
would never pass:

| Account | Debit (YER) | Credit (YER) | Why |
|---|---:|---:|---|
| Trade receivables `11201` | 17,250 | | The asset rose by what the customer owes |
| Sales revenue `41101` | | 15,000 | Revenue was earned |
| Output tax `21301` | | 2,250 | A new liability to the state |
| **Total** | **17,250** | **17,250** | Debit = credit |

The rule governing every line: **assets and expenses increase on the debit side, while liabilities, equity, and revenue
increase on the credit side**. If you are unsure of a line's direction, ask "which account increased?" and apply the rule
to it.

## Full numeric example — rent paid in cash

Recording a rent expense of **150,000 YER** from the main cash box for June:

<Steps>
  <Step title="Open the editor">
    Accounting → Journal Entries → "New entry". The reference fills automatically (`JV-0000123`, for example).
  </Step>
  <Step title="Set the header">
    Date `2026-06-30`, description "June rent — main cash box".
  </Step>
  <Step title="First line — the expense">
    Account "Rent expense" `52201`, debit `150000`, credit empty, note "June rent".
  </Step>
  <Step title="Second line — the cash box">
    Account "Main cash box" `11101`, debit empty, credit `150000`.
  </Step>
  <Step title="Read the totals">
    Debit 150,000 = credit 150,000 — a "Balanced" badge. Had they differed, the button would be disabled.
  </Step>
  <Step title="Post">
    Press "Post entry". The effect appears immediately in both ledgers and the trial balance.
  </Step>
</Steps>

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Rent expense `52201` | 150,000 | |
| Main cash box `11101` | | 150,000 |
| **Total** | **150,000** | **150,000** |

### Three-line example — a payment split between cash and bank

You received **200,000** from a customer: **120,000** in cash to the cash box and **80,000** transferred straight to the
bank account. One three-line entry tells the whole movement:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Main cash box `11101` | 120,000 | |
| Yemen International Bank `11102` | 80,000 | |
| Trade receivables `11201` | | 200,000 |
| **Total** | **200,000** | **200,000** |

This is the practical test of "lines need not be two": any number of debit lines against any number of credit lines, as
long as the two totals are equal.

### Correction example — a reversing entry

You discovered after posting that the rent was **105,000**, not 150,000. The original entry is protected, so the only path
is a reversing entry for the difference:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Main cash box `11101` | 45,000 | |
| Rent expense `52201` | | 45,000 |
| **Total** | **45,000** | **45,000** |

The net result: rent expense is 105,000 and cash is out by 105,000 — while both entries remain visible in the books. That
is the point: **zero effect, preserved history**.

---

## Posting rules — what happens when you press the button

On "Post entry" the system runs a tight sequence, and any failing step returns an explicit error instead of a partial save:

| Step | What it checks |
|---|---|
| 1. Status | The entry is a draft — a posted entry is not posted twice |
| 2. Balance | Debit = credit within 0.01, and the amount is greater than zero |
| 3. Tax period | `assertPeriodOpen` — the posting date is outside any `closed` or `filed` period |
| 4. Fiscal year | `assertAccountingPeriodOpen` — the date is outside any `closed` or `soft_closed` year |
| 5. Atomicity | All statements in one transaction: the status and the lines either succeed together or roll back together |
| 6. Post-execution check | The flip returns the row; zero rows means a race or a previous post → error |
| 7. Audit | The action is recorded in `audit_logs` with the user and time |

<Note>
Checks 3 and 4 read the **entry date**, not today's date. An old draft dated 2025 and posted today is subject to the 2025
period lock. So do not post a batch of old drafts at once before reviewing their dates.
</Note>

```mermaid
sequenceDiagram
    participant U as Accountant
    participant E as Entry editor
    participant P as Posting gates
    participant J as journal_entries
    U->>E: "Post entry"
    E->>P: Status = draft? And balanced?
    P-->>E: Draft and balanced
    E->>P: assertPeriodOpen · assertAccountingPeriodOpen
    P-->>E: Date within an open window
    E->>J: UPDATE ... WHERE status = 'draft' RETURNING id
    J-->>E: One row flipped
    E-->>U: Immediate effect in the ledger and trial balance
    Note over E,J: Zero rows = explicit rejection, not silent success
```

## Common errors

| Message | Cause | Fix |
|---|---|---|
| An "Unbalanced" badge with the "difference" | Total debit ≠ credit | Adjust the lines until they match — do not use the 0.01 tolerance to cover a real difference |
| The "Post entry" button is disabled | Unbalanced, or the amount is zero | Correct the lines or save a draft and complete it later |
| "The tax period is closed" | The entry date falls inside a `closed`/`filed` period | Post with a date in an open period, or reopen the period with an authorised permission |
| "Fiscal year … is closed" | The entry date falls inside a closed fiscal year | The entry belongs to an archived year — record it in the open year with an adjustment entry |
| The edit and delete buttons are disabled | The entry is posted | Create a reversing entry — editing is impossible by design |
| "An account must be selected for every line" | A line has no account selected | An incomplete line is not submitted; select an account or delete the line |
| Posting sometimes fails with a concurrency conflict | A race with another operation on the same row | Retry — the error is explicit and leaves no half-state |

<AccordionGroup>
  <Accordion title="Why can't I edit a posted entry, even a single letter in the description?" icon="lock">
    Because the report you read yesterday and the balance built on it are now history. Editing a posted entry means a
    previous trial balance was wrong — and that cannot be hidden. The system chooses transparency: the original stays, and
    the correction appears as a new entry.
  </Accordion>

  <Accordion title="Can an entry be a single line?" icon="list-check">
    No. A single line can only balance with an amount of zero, which is rejected. The minimum is two lines: a debit and a
    credit. Any larger number is allowed as long as the totals are equal.
  </Accordion>

  <Accordion title="What is the difference between this entry and an automatically generated invoice entry?" icon="arrows-rotate">
    No accounting difference — both are a row in `transactions` with their lines in `journal_entries`. The difference is that
    a module entry is built from the default accounts and linked to its document, while a manual entry you write freely. That
    is why you never duplicate an invoice entry by hand: you would double the revenue.
  </Accordion>

  <Accordion title="The reference fills itself — can I change it?" icon="keyboard">
    Yes, the field is editable. But if you leave it empty it is generated from the `journal_voucher` sequence in the form
    `JV-0000001`. Do not reuse an existing reference — the audit log relies on the reference being unique.
  </Accordion>

  <Accordion title="Can I record an entry in a foreign currency?" icon="calculator">
    Yes. The entry carries a currency and an exchange rate, and the base-currency equivalent is stored on the server, so all
    reports are built on the equivalent. A revaluation difference is recorded in a separate entry against the exchange
    difference account.
  </Accordion>
</AccordionGroup>

## Tips

- **Review "Draft" at the end of every day** and post what is complete. A draft appears in no financial report.
- **Write a note on every line** — six months from now you will not know why the fifth line was 3,750.
- **Enter debit lines first, then credits**; direction errors show up immediately in the balance badge.
- **Check the account nature before direction:** assets and expenses increase on the debit side; liabilities, equity, and revenue on the credit side.
- **Adopt the two-way correction habit:** a reversing entry plus a cross-reference in both descriptions — a faster review a year later.
- **Do not duplicate what the modules generate:** a posted sales invoice already created its entry, and repeating it inflates the books.

<CardGroup cols={2}>
  <Card title="Chart of Accounts" icon="sitemap" href="/en/06-accounting/01-chart-of-accounts">
    The accounts you pick entry lines from — and how to tell a detail account from a group one.
  </Card>
  <Card title="Receipt and Payment Vouchers" icon="receipt" href="/en/06-accounting/03-vouchers">
    Ready-made entries built for you on cash instead of writing their lines by hand.
  </Card>
  <Card title="Financial Controls" icon="shield" href="/en/06-accounting/05-financial-controls">
    Why posting is rejected in a closed period and how true reversal works on every document.
  </Card>
  <Card title="Financial Reports" icon="chart-line" href="/en/06-accounting/04-financial-reports">
    Where the effect of this entry appears after posting, in the trial balance and the statements.
  </Card>
</CardGroup>

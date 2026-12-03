---
title: "Financial Controls — What Stops an Error Before It Reaches the Books"
sidebarTitle: "Financial Controls"
description: "The full governance map: who posts, what is rejected, and how periods lock — permissions, atomic posting, posted finality, period locks, and the audit log."
slug: "en/06-accounting/05-financial-controls"
group: "Accounting & Finance"
language: "en"
created: 2026-09-20
version: "0.36.18"
author: "Ahmed Almaghz"
---

# Financial Controls — What Stops an Error Before It Reaches the Books

![Trial balance — the first thing that exposes a control failure](../assets/accounting/trial-balance.png)

<Info>
Controls are not restrictions on your work but what makes the report you read dependable. Every rule here exists because
its absence allows money that cannot be traced: an unbalanced entry, a double post, a sale from inventory that does not
exist, a correction in an archived year. Read this **before** the first real posting, not after the first problem.
</Info>

- **Location:** controls are enforced across all modules, and their effects appear in Accounting → Year-End Close, and in the audit log `/audit-logs`
- **Permissions:** `accounting.view` / `accounting.create` / `accounting.edit` / `accounting.delete` / `accounting.post` / `accounting.own`
- **Golden rule:** hiding an item from the sidebar is **not** protection — every route is guarded at the route level, and navigating directly by URL is redirected

## The three gates before any financial effect

Every operation passes through three questions in order. A failing question stops the operation and leaves no partial
effect:

```mermaid
flowchart LR
    A["Document · invoice · voucher · entry · payroll"] --> B{"1. Who is allowed? · accounting.post / sales.post"}
    B -->|"No"| X["403 — not executed"]
    B -->|"Yes"| C{"2. Is the date open? · tax period + fiscal year"}
    C -->|"Locked"| Y["Explicit rejection naming the period · no posting and no editing"]
    C -->|"Open"| D{"3. Is the operation sound? · balance · stock · cash · credit"}
    D -->|"No"| Z["Rejection + message naming the gate · overrides are audited when allowed"]
    D -->|"Yes"| E["One atomic transaction · entry + balances + status"]
    E --> F["audit_logs · who · what · when · before/after"]
```

## Control maps — which risk, which control

| Risk | Control | Where it lives |
|---|---|---|
| An unbalanced entry | Posting is blocked unless debit = credit and the amount > 0 (0.01 tolerance) | `accounting/api.ts` — posting |
| Editing after posting | A posted document cannot be edited or deleted — corrections go through reversal | Same file + `reversal.ts` |
| A concurrent double post | The flip is conditional on `AND status = 'draft'` with `RETURNING id` — zero rows = rejection | `postTransaction` |
| Posting in a closed tax period | `assertPeriodOpen` runs before every posting path: entries, vouchers, sales and purchase invoices and returns, payroll, POS, stock adjustments, and currency revaluation | `src/modules/tax/engine.ts` |
| Posting in a closed year | `assertAccountingPeriodOpen` — a `closed` or `soft_closed` period is rejected | `src/modules/accounting/yearEnd.ts` |
| Selling from insufficient stock | The `checkStockSufficiency` gate — **blocking by default**, and an override is recorded with `auditOverride` | `src/core/utils/stockPolicy.ts` |
| Paying from an empty cash box | `getCashBoxGlBalance` reads the book balance from the sum of posted entries | Same file |
| Exceeding a customer credit limit | A check at posting — a value of `0` means "no limit" | Same gate |
| Losing the trace of an edit | `audit_logs`: every create/edit/delete/post/reversal with the user, time, and values | `/audit-logs` |
| An AI agent writing without review | `fail-closed`: every write tool shows an approval card with a summary before execution | `src/modules/ai` |

<Note>
The gates are ordered so that nothing is read before permission is confirmed, and nothing is written before the period is
confirmed. The order is deliberate: checking the period on an unauthorised operation leaks closing information to someone
who does not hold it.
</Note>

## The financial document lifecycle

| Status | Meaning | What you can do |
|---|---|---|
| **Draft** (`draft`) | No financial effect — absent from every report | Edit, delete, post, print |
| **Posted** (`posted`) | An entry was generated and takes effect | Read, print, reverse |
| **Reversed** (`reversed`) | For vouchers: reversed with a mirror entry | Read only — final |
| **Cancelled** (`cancelled`) | A draft discarded before posting | Read only |
| **Period closed** | The period or year was closed | No new posting with a date inside it |

## Separation of duties (SoD)

| Role | Accounting access |
|---|---|
| `super_admin` / `admin` | Everything, including roles and settings |
| `manager` | View / create / edit / **post** |
| `accountant` | View / create / edit / **post** — daily operations |
| `sales_rep` | No accounting access — creates draft invoices through `sales.create` |
| `viewer` | Read only |

The practical separation: a **sales rep** creates a draft invoice, an **accountant** posts it, a **manager** closes the
period. No single person combines creation, approval, and closing — which is what gives the audit log meaning.

<Note>
`accounting.own` adds a fourth dimension: its holder sees only their own documents. Useful for a rep who helps with entry
input without seeing anyone else's books. Granting and revoking are managed from
[Users and Roles](/en/05-users-roles/index).
</Note>

---

## Complete example — a cash sale with tax, step by step

Scenario: a cash sale of **100,000** + 15% tax = **115,000**, and the line's frozen cost is **60,000**. Accounts: cash
`11101`, revenue `41101`, output tax `21301`, cost of sales `51101`, inventory `11301`.

<Steps>
  <Step title="Create the invoice">
    Sales → Sales Invoices → "New invoice" (requires `sales.create`). Customer: the default cash customer, payment type: cash, cash box: a box linked to an account.
  </Step>
  <Step title="Add the line">
    An item priced 100,000 with quantity 1. The system freezes `unit_cost` **at posting time**, not at entry time.
  </Step>
  <Step title="Save a draft">
    No entry yet, and no effect on receivables — a cash invoice does not touch the customer balance.
  </Step>
  <Step title="Post — the gates run">
    Is the tax period open? Is the fiscal year open? Is stock sufficient? Does the cash balance cover it? All pass.
  </Step>
  <Step title="Atomic execution">
    The sale entry and the cost entry are written together in one transaction, and the status flips to `paid`.
  </Step>
</Steps>

| Entry | Account | Debit (YER) | Credit (YER) |
|---|---|---:|---:|
| Sale | Cash `11101` | 115,000 | |
| | Sales revenue `41101` | | 100,000 |
| | Output tax `21301` | | 15,000 |
| Cost | Cost of sales `51101` | 60,000 | |
| | Inventory `11301` | | 60,000 |

The result: `paid_amount = 115,000`, the status is **paid**, the customer balance is unchanged (cash sale), and inventory
fell by the quantity sold. Note that these are **two entries** rather than one — the sale and the cost are separate in
reference (`INV-…` and `INV-…-COGS`) but atomic together.

### What if you discover the error after posting?

The correct price was 90,000, not 100,000. The invoice is posted, so editing and deleting are disabled. The paths:

| Document | Correct path | Why |
|---|---|---|
| Sales invoice | A **sales return** for the difference through the real create and post flow | It reverses the revenue, the tax, and the actual frozen cost |
| Manual entry | A **reversing entry** `REV-0000123` mirroring the debits and credits | The original stays posted, and the pair nets the effect to zero |
| Receipt/payment voucher | **Reversal** generating a mirror of the actual legs and flipping the status to `reversed` | No double reversal — the guard rejects an existing `REV-` |

<Warning>
**Never fix a posting error by editing the original.** Any attempt opens the door to two different books for the same
period: one read yesterday and one read today. Reversal makes both correct at the same time.
</Warning>

---

## Fixed assets — IAS 16 controls

A fixed asset passes through stricter controls than any other document, because its error compounds over years:

| Stage | Entry | What the control prevents |
|---|---|---|
| Capitalisation | Debit `12101` / credit cash | A capital purchase being recorded as an immediate expense |
| Monthly depreciation | Debit `52601` / credit `12102` | Repeating the same month — reference `DEP-YYYY-MM-FA-0001` |
| Disposal | Debit `12102` + proceeds / credit `12101` + gain or loss | A disposed asset staying in the books |

- **Cost is never edited after creation**, and the purchase date locks after the first posted depreciation.
- **The instalment never exceeds `cost − salvage`**, and salvage must be less than cost.
- **The difference on sale** = `proceeds − NBV`, posted as a gain on `41902` or a loss on `52301`.

Full details and numeric examples are in [Year-End Close and Assets](/en/06-accounting/06-year-end-assets).

## Governing rules — summary

| Rule | Detail |
|---|---|
| `SUM(je)` is the single source of truth | Balances are computed from posted entries; the `accounts.balance` column is a display mirror never summed with them |
| Posted is final | No editing or deleting — reversal only, and double reversal is impossible (the `REV-` guard) |
| The ledger is in the base currency | A foreign document is posted at its server-computed equivalent; the difference is a separate entry |
| Tax is a split, not one account | Output `21301` is credit, input `21302` is debit under the same group |
| Cost is frozen at sale time | `unit_cost` is stored at posting; a return reverses the actual cost, not an estimated ratio |
| Locking happens on posting, not entry | Drafts are free at any date; the posting moment checks the period and the year |
| Blocking by default | An unconfigured stock, credit, or cash policy means blocking; overrides are recorded |
| Approval before automated writing | The AI agent shows a summary; with no approval, nothing executes |

## Common errors

| Message | Gate | Fix |
|---|---|---|
| "The tax period is closed" | `assertPeriodOpen` | Post with a date in an open period, or reopen the period with an authorised permission |
| "Fiscal year … is closed" | `assertAccountingPeriodOpen` | Posting in a closed year is forbidden — record it in the open year |
| "Insufficient stock" | `checkStockSufficiency` | Lower the quantity, transfer from another warehouse, or request an audited override |
| "Cash balance does not cover this" | `getCashBoxGlBalance` | Fund the cash box with a receipt voucher first, or change the cash box |
| "Credit limit exceeded" | The credit check | Collect a payment first, or raise the limit from the customer card |
| "Unbalanced entry" | The balance check | Make the two totals equal (0.01 is for rounding only) |
| "Already reversed" | The `REV-` guard | No second reversal — review the existing reversing entry |
| "The invoice is posted — editing is disabled" | Posted finality | Create a return for the difference |
| "Request processing conflict" | A concurrency race on the same row | Retry — the operation was not executed, and is not half-executed |

<AccordionGroup>
  <Accordion title="Why doesn't the system retry posting automatically on a conflict?" icon="arrows-rotate">
    Because a silent retry hides the cause. The system rejects and returns a conflict message, and you retry deliberately.
    What matters is that the state did not change: the conflict happens **before** any write, not in the middle of one — so a
    retry is always safe.
  </Accordion>

  <Accordion title="What is the difference between a closed period and a closed year?" icon="clock-rotate-left">
    A tax period (`tax_periods`) is a filing window: `open` → `closed` → `filed` (final). A fiscal year
    (`accounting_periods`) is a books window: `open` → `soft_closed` → `closed`, and it may be annual, monthly, or
    quarterly. The two locks are independent: a tax period may close while the year stays open, and vice versa.
  </Accordion>

  <Accordion title="A period is 'soft closed' — does that block posting?" icon="lock">
    Yes, `soft_closed` also rejects posting on the operational path. The difference is that it is **reopenable** on review,
    while `closed` is final. It is used to review a month before closing it for good.
  </Accordion>

  <Accordion title="I overrode the stock gate — what happens?" icon="triangle-exclamation">
    The override is recorded in `audit_logs` with the user and the reason, and appears in the audit log. The gate does not
    block you absolutely when the user holds the permission and a documented intent — but it makes the override
    **visible**, and that is the real control.
  </Accordion>

  <Accordion title="Can an AI agent post without my approval?" icon="robot">
    No. Write tools run `fail-closed`: a card shows a summary of the operation (document, amount, accounts) and nothing
    executes before your approval. Read-only tools run without approval.
  </Accordion>
</AccordionGroup>

## Tips

- **Review the "Draft" filter at the end of every day** — drafts are invisible in every report, and the largest source of drift from reality.
- **Confirm "Balanced" before any large posting** — the cheapest preventive check.
- **Do not enter by hand what the modules generate:** a posted invoice's entry already exists, and repeating it inflates the books.
- **Review overrides weekly** in the audit log: a sale below zero or a payment above the balance deserves a question.
- **A closed year is an archive:** any correction relating to it is recorded in the open year with an adjustment entry and a cross-reference.

<CardGroup cols={2}>
  <Card title="Year-End Close and Reversal" icon="clock-rotate-left" href="/en/06-accounting/06-year-end-assets">
    How the lock is actually applied, and how true reversal works on each document type.
  </Card>
  <Card title="Settings — Default Accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    The gate that blocks posting when a required account is missing from the link map.
  </Card>
  <Card title="Tax Periods" icon="percent" href="/en/06-accounting/07-vat-periods">
    The tax period, its three states, and why it differs from the fiscal year.
  </Card>
  <Card title="Users and Roles" icon="users" href="/en/05-users-roles/index">
    Who holds `accounting.post` in your company and how permissions are granted and revoked.
  </Card>
</CardGroup>

---
title: "Financial Reports — From Entry to the Four Statements"
sidebarTitle: "Financial Reports"
description: "Ledger, trial balance, balance sheet, income statement, and cash flow — how they are built from posted entries alone, and how to read them together."
slug: "en/06-accounting/04-financial-reports"
group: "Accounting & Finance"
language: "en"
created: 2026-09-12
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Financial Reports — From Entry to the Four Statements

![Trial balance — a snapshot of the books as of a date](../assets/accounting/trial-balance.png)

<Info>
Everything you posted — entries, vouchers, invoices, payroll runs — ends up here. But these pages are not five independent
reports: they are **one derivation chain**. The trial balance aggregates the entries, the income statement reads the
temporary accounts from it, the balance sheet reads the rest, and cash flow explains the gap between profit and cash.
Anyone who understands this sequence can find any error on their own.
</Info>

- **Location:** Sidebar → Accounting
- **Permissions:** `accounting.view` to view, `reports.export` to export from the reports hub
- **Date filters** are read in your device's local time and displayed in the Arabic format

## The derivation chain

The diagram is the heart of the chapter: every arrow means "reads from", not "posts to". Nothing flows upward.

```mermaid
flowchart TB
    JE["journal_entries + transactions · status = 'posted' only"] --> TB["Trial balance · as of date"]
    JE --> GL["Ledger · one account + running balance"]
    TB --> IS["Income statement · revenue − expenses"]
    TB --> BS["Balance sheet · assets = liabilities + equity"]
    IS -->|"net profit"| BS
    IS --> CF["Cash flow statement · indirect method"]
    BS -->|"change in cash"| CF
    GL -.->|"finest detail"| DBG["Diagnose any difference"]
    TB -.-> DBG
```

The governing rule: **a draft does not exist accounting-wise**. Every report reads `status = 'posted'` exclusively, and
does not read the `accounts.balance` column — that is a display mirror that double-counts openings if summed with entries.

## The five reports — which question each answers

| Report | Route | Time dimension | Question |
|---|---|---|---|
| **Ledger** | `/accounting/ledger` | Period + opening balance | What movements hit this account, and how did its balance accumulate? |
| **Trial balance** | `/accounting/trial` | **As of date** | Are the books balanced, and what is each account's balance? |
| **Balance sheet** | `/accounting/balance` | **As of date** | What do we own and owe at a moment in time? |
| **Income statement** | `/accounting/profit` | **Period** (from — to) | Did we profit in this period, and how much? |
| **Cash flow** | `/accounting/cashflow` | **Period** | Where did cash come from and where did it go? |

---

## Ledger — the finest level

![Ledger — movements of a specific account with a running balance](../assets/accounting/ledger.png)

- Select the **account** from the list, and set a **period** or leave it empty for all movements.
- Every row shows the date, description, debit, credit, and the **running balance** after the movement.
- **The opening balance appears as the first line:** the sum of everything posted **before** the period start, so you begin from a correct balance rather than zero.
- Cards at the top of the screen: total debit, total credit, and the net balance for the selected period.
- Excel and PDF export with the same columns and period.

Typical use: a bank reconciliation for one month, or reviewing a customer statement before calling them. It is also the
**last diagnostic tool**: when you do not understand a balance in the trial balance, open its ledger and read the lines.

![General ledger — every movement on the accounts with a running balance](../assets/reports/general-ledger.png)

## Trial balance — the snapshot of the books

| Feature | Detail |
|---|---|
| "As of date" filter | A single date showing cumulative balances from the start of the books through that day |
| Quick periods | Today / This month / This year / All — with one click |
| Columns | Code, name, debit, credit, balance |
| Totals row | Total debit must equal total credit — if they differ, there is an input fault |
| Jump to ledger | Hover over an account row and a link appears, taking you to its ledger for the same period |
| Search and export | Search by code or name + Excel/PDF with a header carrying the company name and the date |

<Note>
The trial balance shows **detail** accounts with their balances. Group accounts may appear with a zero balance because
their balance is the sum of their children, not of their own entries. If you see "a group at zero with its details
carrying balances", the screen has not finished computing — reload.
</Note>

![Trial balance — every account with its debit, credit, and balance](../assets/reports/trial-balance-report.png)

## Balance sheet — the moment

![Balance sheet — the balance indicator at the top of the report](../assets/accounting/balance-sheet.png)

| Section | Content |
|---|---|
| Assets | Accounts of type "assets" ordered by the tree — including contra accounts such as accumulated depreciation `12102` |
| Liabilities | Accounts of type "liabilities" — including `21302` input tax with its debit nature |
| Equity | Accounts of type "equity" + the period result |

**The balance indicator** at the top of the report verifies the equation:

**Assets = Liabilities + Equity** within a **0.01** tolerance

- Satisfied: a green **"Balanced"** badge.
- Not satisfied: a yellow badge showing the **difference amount** explicitly, such as "Difference 12,500 YER".

A small constant difference that will not disappear is usually caused by an opening entry missing its counterpart, or an
account posted with a nature opposite to its type.

## Income statement — the period

![Income statement — revenue, expenses, and the period net](../assets/accounting/income-statement.png)

1. **Revenue:** every account of type "revenue" with its balance **for the period** + a total.
2. **Expenses:** every account of type "expenses" with its period balance + a total.
3. **Net profit** = revenue − expenses on a distinguished row (positive = profit, negative = loss).
4. **A bar chart** comparing revenue, expenses, and net visually.
5. Excel and PDF export.

<Warning>
The income statement reads **period movement**, not the cumulative balance. A revenue account with a cumulative balance of
5,000,000 may show as zero in the income statement of an empty month. This is correct, not a fault — the period you choose
governs.
</Warning>

![Profit analysis — profitability by product and period, built from actual invoices](../assets/reports/profit-analysis.png)

## Cash flow statement — explaining the gap

![Cash flow statement — the indirect method](../assets/accounting/cash-flow.png)

The **indirect** method: it starts from net profit and adjusts it for non-cash differences, to explain why cash changed by
an amount different from profit.

| Section | What it aggregates |
|---|---|
| **Operating** | Net profit + depreciation − increase in receivables − increase in inventory + increase in payables |
| **Investing** | Purchases and disposals of fixed assets |
| **Financing** | Loans, capital injections, drawings |

Net change in cash = the sum of the three sections, and it must match the difference between the cash balance at the start
and end of the period. If it does not match, there is an unclassified cash movement.

---

## The unified numeric example — four reports from five movements

A business started with **1,000,000** in cash capital, then: bought goods for **400,000** cash, made a cash sale of
**300,000** with a cost of goods of **180,000**, paid rent of **50,000** cash.

**Trial balance as of month end:**

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Cash `11101` | 850,000 | |
| Inventory `11301` | 220,000 | |
| Capital `31101` | | 1,000,000 |
| Sales revenue `41101` | | 300,000 |
| Cost of sales `51101` | 180,000 | |
| Rent expense `52201` | 50,000 | |
| **Total** | **1,300,000** | **1,300,000** |

**Income statement:** 300,000 − (180,000 + 50,000) = **net profit 70,000**.

**Balance sheet:** assets (cash 850,000 + inventory 220,000 = **1,070,000**) = equity (capital 1,000,000 + period profit
70,000) → **"Balanced"**.

**Cash flow:**

| Section | Account |
|---|---:|
| Operating: profit 70,000 − inventory increase 220,000 | **−150,000** |
| Investing | 0 |
| Financing: capital | **+1,000,000** |
| **Net change in cash** | **850,000** |

And 850,000 is the cash balance itself — the report explains the figure rather than repeating it. The negative operating
value is the message: **profit is not cash**, and inventory swallowed the difference.

<Note>
The sale and purchase here were cash, so receivables did not change. In real trading the operating section also adds
changes in receivables and payables plus depreciation — and those are usually what explain the gap between profit and cash.
</Note>

---

## Opening balances in the reports

An opening balance is not entered "as a side input" — it is **posted as a balanced entry** whose other side is the opening
balances account `31201`:

| From | To | Effect |
|---|---|---|
| Chart of accounts — the opening balance field | A posted entry: debit/credit of the account | Appears in its ledger as the first line |
| The same entry | Credit/debit of `31201` | Preserves the equation without breaking it |

The result: openings appear automatically in the trial balance, balance sheet, and income statement, with no manual
handling. The only condition is that the generated entry is **posted**, not a draft.

## The monthly close routine — in order

The order is not a preference: each step reveals the error of the next, so you start with the narrowest and end with the
broadest.

<Steps>
  <Step title="Zero out the drafts">
    Open journal entries and vouchers on the "Draft" filter. Post what is complete and delete what was abandoned — never read a report that still contains drafts.
  </Step>
  <Step title="Read the trial balance">
    Confirm total debit = total credit "as of" month end. If they differ, stop — nothing after this is meaningful.
  </Step>
  <Step title="Check the balance sheet">
    Look for the "Balanced" badge. A small constant difference means a missing opening or an account with a nature opposite its type.
  </Step>
  <Step title="Review the income statement">
    Compare each line with last month. A 300% jump in a single expense deserves a question before the close, not after.
  </Step>
  <Step title="Explain the cash flow">
    Match the net change with the difference in the cash balance between the start and end of the month. A mismatch means an unclassified movement.
  </Step>
  <Step title="Export and save">
    Export all four to PDF and save them next to the month close. Live reports change; a saved copy does not.
  </Step>
</Steps>

## Important rules

| Rule | Detail |
|---|---|
| Posted only | A draft is absent from every report without exception |
| Moment versus period | The trial balance and balance sheet are "as of a date"; income and cash flow are "for a period" |
| 0.01 tolerance | Any larger difference in the balance sheet equation deserves immediate investigation |
| No editing posted documents | Every correction appears as a new entry after posting |
| The base currency | All reports are in the base currency; foreign documents are posted at their equivalent |

## Common errors

| Observation | Cause | Fix |
|---|---|---|
| The balance sheet is "not balanced" by a constant difference | A missing entry or an account posted with the wrong nature | Start from the trial balance, then the ledger of the suspected account |
| An account balance does not match its ledger | Reports on two different periods, or unposted drafts | Unify the date and confirm everything is posted |
| Opening balances do not appear | The opening entry is still a draft | Post it from journal entries |
| The trial balance is unbalanced after openings | A missing or duplicated counterpart | Confirm every opening passed through `31201` |
| The income statement shows zero | The selected period has no entries | Change the period — the account shows movement, not a balance |
| Net cash flow does not match the cash balance | A cash movement not classified in any section | Review the cash and bank movements in the period |

<AccordionGroup>
  <Accordion title="Why does the trial balance read 'as of date' and the statements 'for a period'?" icon="clock-rotate-left">
    Because the balance sheet is a point-in-time snapshot: your assets today, not "the month's assets". Income and cash
    flow are events over a duration. So you cannot compare one month's income statement with a balance sheet "as of" the
    end of another month without being aware of the difference.
  </Accordion>

  <Accordion title="Can I compare period against period inside the report?" icon="columns">
    Yes, in the income statement and cash flow: set two periods to display them side by side. An empty period shows zeros —
    which is correct, not an error, and the most common cause of "why did the numbers disappear?".
  </Accordion>

  <Accordion title="The balance sheet is balanced but the numbers look wrong — where do I look?" icon="magnifying-glass">
    Balance means "the accounts are equal", not "the accounts are correct". Look at nature: an expense recorded on a
    revenue account keeps the equation intact and ruins the statement. Open the income statement and compare each line with
    what you expect.
  </Accordion>

  <Accordion title="How do I export a report exactly as I see it now?" icon="floppy-disk">
    The Excel or PDF button at the top of each report exports **what the screen shows with its current filters**, not all
    the data. For consolidated exports across modules, use the [reports hub](/en/14-reports/02-reports-hub) with the
    `reports.export` permission.
  </Accordion>
</AccordionGroup>

## Tips

- **Month-end routine:** drafts ← trial balance ← balance sheet ← income statement. The order exposes errors at the first step.
- **Use "as of date"** to compare month ends (30/6 against 31/7) and catch illogical jumps.
- **The trial balance → ledger link** is the fastest investigation path: a strange balance ← its ledger ← the suspicious movement.
- **Always explain net cash** — and if you cannot, receivables and inventory are the first things that swallow the gap between profit and cash.
- **Export every closed report** and save it with the month close; later reports change, a saved copy does not.

<CardGroup cols={2}>
  <Card title="Controls Before the Reports" icon="shield" href="/en/06-accounting/05-financial-controls">
    The rules that ensure what you read here is posted, balanced, and dependable.
  </Card>
  <Card title="Year-End Close and Assets" icon="clock-rotate-left" href="/en/06-accounting/06-year-end-assets">
    How the fiscal year is sealed after these statements are approved, and how depreciation appears in them.
  </Card>
  <Card title="Journal Entries" icon="file-invoice" href="/en/06-accounting/02-journal-entries">
    When a report exposes a fault, this is where you correct it.
  </Card>
  <Card title="Reports Hub" icon="chart-line" href="/en/14-reports/02-reports-hub">
    Thirty more reports reading from the same posted entries.
  </Card>
</CardGroup>

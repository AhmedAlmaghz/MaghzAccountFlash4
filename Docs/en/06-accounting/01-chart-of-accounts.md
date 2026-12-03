---
title: "Chart of Accounts — The Structure Every Amount Lands On"
sidebarTitle: "Chart of Accounts"
description: "The five types, group versus detail accounts, automatic code suggestion, opening balances, and filters — the foundation every entry and report reads from."
slug: "en/06-accounting/01-chart-of-accounts"
group: "Accounting & Finance"
language: "en"
created: 2026-09-12
version: "0.36.18"
author: "Ahmed Almaghz"
---

# Chart of Accounts — The Structure Every Amount Lands On

![Chart of accounts screen — hierarchical view with four filters](../assets/accounting/chart-of-accounts.png)

<Info>
No amount exists in MaghzAccount without an account: every entry, voucher, and invoice ends up on a leaf here. The trial
balance and the income statement do not know what an amount means — they read the **account name** and its nature.
So any disarray in the tree passes straight through to the statements. This page explains how to build it right once,
and how to maintain it without breaking report history.
</Info>

- **Location:** Sidebar → Accounting → Chart of Accounts
- **Route:** `/accounting/chart`
- **Permissions:** `accounting.view` to view, `accounting.create` to add, `accounting.edit` to edit, `accounting.delete` to delete
- **Audit:** every add, edit, and delete is recorded in the audit log with old and new values

<Note>
The system does not start with an empty tree. On first run a **ready-made tree** is created with five main types and
their group and key detail accounts. Your job is not to build it from scratch, but to add your detail accounts under it
and adjust what does not fit your activity — then configure [Default Accounts](/en/04-settings/06-default-accounts).
</Note>

---

## Structure: two accounts in one garment

Every row in the tree is one of two kinds, and the difference is not cosmetic — it is a difference in **who holds the balance**:

| Type | Meaning | How its balance is computed | Accepts entries? |
|---|---|---|---|
| **Group account** (Group) | A roll-up node where no movements are recorded | The sum of its children's balances, automatically | **No** |
| **Detail account** (Leaf) | A final account where entries are recorded | From its posted entries only | Yes |

```mermaid
erDiagram
    ACCOUNTS ||--o{ ACCOUNTS : "parent_id — parent"
    ACCOUNTS ||--o{ JOURNAL_ENTRIES : "records onto"
    ACCOUNTS {
        uuid id
        varchar code "unique code within the company"
        varchar type "asset/liability/equity/revenue/expense"
        varchar nature "debit/credit"
        boolean is_group "roll-up node?"
        boolean is_active "disabled: visible but unusable"
    }
    JOURNAL_ENTRIES {
        numeric debit
        numeric credit
        uuid account_id
    }
```

The diagram shows the governing relationship: `ACCOUNTS` points to itself through `parent_id`, forming the tree, and
`JOURNAL_ENTRIES` points to detail accounts only. That is why a group account holds no balance of its own — nothing in
the entries table points to it.

## The five types and their code prefixes

| Type | Prefix | Examples from the default tree | Nature |
|---|---|---|---|
| Assets | `1` | Cash and banks `111`, receivables `112`, inventory `113`, fixed assets `12` | Debit |
| Liabilities | `2` | Payables `211`, taxes `213`, employee accruals `215` | Credit |
| Equity | `3` | Capital `311`, opening balances `312`, retained earnings `321` | Credit |
| Revenue | `4` | Sales `411`, sales discounts `412`, other revenue `42` | Credit |
| Expenses | `5` | Cost of sales `51`, operating expenses `52`, production costs `53` | Debit |

### A real slice of the default tree

```
1  Assets                        (group)
└── 11  Current Assets           (group)
    └── 111  Cash and Banks      (group)
        ├── 11101  Main Cash                 (detail — debit)
        ├── 11102  Yemen International Bank  (detail — debit)
        └── 11103  Jaib Wallet               (detail — debit)
4  Revenue                       (group)
└── 41  Sales Revenue            (group)
    └── 411  Sales               (group)
        ├── 41101  Product Sales             (detail — credit)
        └── 41102  Service Sales             (detail — credit)
```

The balance of `111` = `11101` + `11102` + `11103`. Never attempt to enter a movement on `111`: the screen lets you open
and expand it, but saving onto a group account is rejected.

## Special cases in the default tree

| Account | Type | Nature | Why it looks contradictory |
|---|---|---|---|
| `12102` Accumulated depreciation | Asset | **Credit** | A contra-asset that reduces the asset — it stays under assets because that is its place on the balance sheet |
| `21302` Input tax | Liability | **Debit** | A contra-liability that reduces what you owe the state |
| `31201` Opening balances | Equity | Credit | The counterpart to every opening balance, so it never breaks the equation |
| `41103` Sales returns | Revenue | Credit | Posted as a debit on the return, reducing net revenue |

These four accounts confuse new users the most: "an asset account with a credit nature?" — yes, and it is deliberate
design, not a data-entry error.

---

## The screen: one view, four filters

The screen shows the tree hierarchically: a group account has an expand arrow, a detail account does not. Press the arrow
to go one level down, and press the row itself to open the edit dialog.

**The filters at the top of the screen work together** — each narrows the result of the previous one:

| Filter | Options | Behaviour |
|---|---|---|
| Search | Free text | Matches the code or the Arabic or English name, and keeps the parent path visible so you can see where the result sits |
| Type | Assets / Liabilities / Equity / Revenue / Expenses | Shows accounts of a single type |
| Nature | Debit / Credit | Shows accounts of a single nature |
| Status | Active / Inactive | Separates active from disabled |

When any filter is applied the tree expands automatically and matching rows appear with their parents. The **"Expand all"**
and **"Collapse all"** buttons shorten navigation in a large tree.

<Info>
The global search `Ctrl+K` reaches accounts too: type the code or name, and it highlights the result and takes you to it.
Use it when you know the code but not where its parent sits in the tree.
</Info>

**Summary cards at the top of the page:**

| Card | What it shows exactly |
|---|---|
| Total accounts | The count of every account (group + detail) |
| Groups | The count of group accounts alone |
| Total balances | The sum of balances of **detail** accounts only |
| Total debit side | The sum of balances of accounts with a debit nature |
| Total credit side | The sum of balances of accounts with a credit nature |

<Warning>
The "debit" and "credit" cards group accounts by their **recorded nature**, not by the sign of their balance.
Account `12102` (accumulated depreciation) appears in the credit card because it is recorded with a credit nature. Do not
expect the two cards to sum to the same value — equality is a requirement of the trial balance, not of the tree cards.
</Warning>

## Export

The screen exports to **Excel** and **PDF** from the toolbar. The Excel file carries every column: code, Arabic name,
English name, type in Arabic, nature, classification (group/account), status, and balance. The PDF carries the code, name,
type, and balance, with the company name and RTL direction.

---

## Adding an account

Press **"Add account"** and fill in the form:

| Field | Description | Required |
|---|---|---|
| Code | The account number within the hierarchy (example: `11104` under `111`) | Yes |
| Arabic name | For example "Aden Cash" — this is what appears in every report | Yes |
| English name | For example `Aden Cash` — for English reports and export | No |
| Parent | The group account above — **selecting it inherits type and nature and suggests the next code** | Recommended |
| Type | Assets / Liabilities / Equity / Revenue / Expenses (inherited from the parent and locked) | Yes |
| Nature | Debit / Credit (inherited from the parent and locked) | Yes |
| Group | Enable it if the account is a roll-up node where no movements are recorded | No (detail by default) |
| Active | A disabled account appears in reports but is blocked in new entries | No (active by default) |

When you pick a parent, the "Type" and "Nature" fields lock to what the parent passes down — you cannot create an asset
account under "Liabilities". If you want a different type, pick a different parent.

### Automatic code suggestion — and how to keep ownership of it

- When you pick a parent, the system suggests the **first available code** beneath it. Parent `111` containing `11101`, `11102`, and `11103` ← suggests `11104`.
- The suggestion **does not overwrite a code you typed yourself**: once you type in the field the system treats the code as "yours" and will not re-suggest when you change the parent.
- To return to the suggestion, press **"Regenerate code"**.
- When editing an existing account, its current code is preserved and not written over.

### Opening balance — add only

When creating a detail account you can enter an **opening balance**, its side (debit/credit), and its date. The balance is
posted as a balanced entry whose other side is the opening balances account `31201`, so it appears automatically in the
[ledger](/en/06-accounting/04-financial-reports) and the trial balance.

| Rule | Detail |
|---|---|
| Field disabled on edit | The opening balance is not edited by hand — correct it with an adjustment entry |
| The entry is created once | The `opening_balance_posted` field prevents posting the opening twice |
| Date is optional | Leaving it empty means today's date; set it if the openings belong to an earlier date |
| A group account accepts no opening | Because its balance is the sum of its children |

<Note>
If you entered an opening balance and it does not appear in the report, the first cause is that the generated entry is
still a **draft**. Post it from [Journal Entries](/en/06-accounting/02-journal-entries), or open it and complete the posting.
</Note>

---

## Workflow — adding "Aden Cash"

<Steps>
  <Step title="Open the add form">
    Accounting → Chart of Accounts → "Add account".
  </Step>
  <Step title="Pick the parent">
    In the "Parent" field choose "Cash and Banks" (`111`). Note that the type (assets) and nature (debit) filled in automatically, and the suggested code appeared.
  </Step>
  <Step title="Complete the names">
    Type "Aden Cash" in Arabic and `Aden Cash` in English. The Arabic name is what appears in every later entry and report.
  </Step>
  <Step title="Enter the opening balance if any">
    For example 500,000 debit dated at the start of the books. A balanced entry is created through `31201`.
  </Step>
  <Step title="Leave the classification as detail">
    "Group" off and "Active" on. Save.
  </Step>
  <Step title="Verify the position">
    Search for `11104` in the tree and confirm it appears under `111` with the correct balance.
  </Step>
</Steps>

## What is allowed and what is blocked

| Operation | Detail with no entries | Detail with entries | Group |
|---|---|---|---|
| Edit name/code/nature | ✓ | ✓ (balance is not edited) | ✓ |
| Enter an opening balance | ✓ on creation only | ✗ — through an entry | ✗ |
| Delete | ✓ with confirmation | ✗ — "Cannot delete an account that has journal entries" | ✗ if it has children |
| Add children | ✗ | ✗ | ✓ |
| Record an entry on it | ✓ | ✓ | ✗ |
| Disable | ✓ | ✓ | ✓ |

---

## Common errors

| Message / behaviour | Cause | Fix |
|---|---|---|
| "Duplicate code" | The code is used by another account in the same company | Enter a different code or press "Regenerate code" |
| "Cannot delete an account that has journal entries" | The account has posted entries | Disable it instead of deleting — disabling preserves report history |
| A group account's balance cannot be edited | Its balance is always the sum of its children | Adjust children's balances through entries |
| The account does not appear in the entry editor | The account is a group or is disabled | Use an active detail account |
| The suggested code did not change after changing the parent | You typed the code by hand, so it became "yours" | Press "Regenerate code" |
| A "similar account" warning appears before saving | The name duplicate guard found a close name (similarity ≥ 85%) | Review the card shown — if it is different, confirm to continue |

<AccordionGroup>
  <Accordion title="Why does the system refuse a posting on a group account?" icon="triangle-exclamation">
    Because a group account is not an account but a display node. If it accepted entries, its balance would become its own
    entries plus its children's balances, and amounts would double in reports. So it is blocked at the source: the picker
    does not show it, and the server rejects it.
  </Accordion>

  <Accordion title="How do I correct an account balance that contains a wrong movement?" icon="arrows-rotate">
    Do not edit the balance — it is a mirror of the entries and cannot be changed. Create a **reversing entry** that removes
    the wrong amount, then a correct entry if needed. The historical effect stays visible, and that is deliberate for audit.
  </Accordion>

  <Accordion title="I deleted an account and an old report broke?" icon="clock-rotate-left">
    Deletion is blocked on any account with posted entries, so old reports are protected by design. An account with no
    entries can be deleted because it never appeared in any report. The practical rule: **disable, do not delete**, except
    what was created by mistake and never used.
  </Accordion>

  <Accordion title="Can the debit and credit totals on the tree cards ever be equal?" icon="calculator">
    Not necessarily, and the cards are not measured by this. Equality is a requirement of the **trial balance** because it
    aggregates posted entries. The tree cards aggregate account balances by their recorded nature, and a contra account
    such as `12102` appears on the credit side even though its type is "assets".
  </Accordion>

  <Accordion title="When should I use a group account instead of a detail one?" icon="sitemap">
    When you want a roll-up level in the statements only: "Administrative expenses" groups "Rent" and "Electricity" and
    shows as one total in the income statement. The entry always lands on the last leaf.
  </Accordion>
</AccordionGroup>

## Tips

- **Three levels are enough:** type ← group ← detail account. A fourth level adds browsing without benefit.
- **Leave gaps in numbering** (`11101`, `11105`) to absorb new accounts without renumbering later.
- **Disable, do not delete:** disabling hides the account from entry editors and keeps report history intact.
- **Standardise naming from the start:** "Rent expense" everywhere, not "Rent" once and "Monthly rent" another time.
- **Check both sides after openings:** if the trial balance does not balance right after entry, an opening entry is missing its counterpart.
- **Export the tree to Excel** and keep a copy with your accountant; it is the fastest reference when reviewing a strange balance.

<CardGroup cols={2}>
  <Card title="Journal Entries" icon="file-invoice" href="/en/06-accounting/02-journal-entries">
    How these accounts become balanced debit and credit lines in a single editor.
  </Card>
  <Card title="Default Accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    A table that links every system behaviour to an account from this tree automatically — configure it after building the tree.
  </Card>
  <Card title="Financial Reports" icon="chart-line" href="/en/06-accounting/04-financial-reports">
    How these account balances are read in the trial balance, balance sheet, and income statement.
  </Card>
  <Card title="Financial Controls" icon="shield" href="/en/06-accounting/05-financial-controls">
    The rules that block entries on group or disabled accounts before they reach the books.
  </Card>
</CardGroup>

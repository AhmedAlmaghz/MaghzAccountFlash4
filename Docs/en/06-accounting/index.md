---
title: "Accounting Module — User Guide"
sidebarTitle: "Accounting Module"
description: "The accounting core of the system: a standards-aligned chart of accounts, journal entries, receipt and payment vouchers, and the four financial statements."
slug: "en/06-accounting/index"
group: "Accounting & Finance"
language: "en"
created: 2026-09-12
version: "0.36.17"
author: "Ahmed Almaghz"
---

# Accounting Module — User Guide

<Info>
The core of the accounting system: a chart of accounts aligned with double-entry standards, journal entries,
receipt and payment vouchers, and the four financial statements.
</Info>

## Overview

The accounting module is the reference every other module flows into: a sales invoice is posted and creates an entry, a receipt voucher lowers a customer balance, a purchase invoice raises a payable. If you are new to the system, work through the reading map below in order.

**Path:** Sidebar ← **Accounting**. The parent page `/accounting` shows navigation cards for every screen:

| Screen | Route | Purpose |
|---|---|---|
| Chart of accounts | `/accounting/chart` | Hierarchical account structure and management |
| Journal entries | `/accounting/journal` | Entering and posting manual entries |
| Receipt vouchers | `/accounting/receipt-vouchers` | Money received from customers |
| Payment vouchers | `/accounting/payment-vouchers` | Money paid to suppliers and for expenses |
| Ledger | `/accounting/ledger` | Movements of a single account with a running balance |
| Trial balance | `/accounting/trial` | Balances of every account as of a date |
| Balance sheet | `/accounting/balance` | Assets against liabilities and equity |
| Income statement | `/accounting/profit` | Revenue, expenses, and net profit for the period |
| Cash flow statement | `/accounting/cashflow` | Cash movement using the indirect method |

## "Where do I start?" — reading map

1. **Chart of accounts first** (`01-chart-of-accounts.md`): understand the hierarchy, the five types, and debit/credit nature. Nothing else means anything before that — every entry and voucher lands on accounts from the tree.
2. **Journal entries second** (`02-journal-entries.md`): the heart of double-entry accounting. Learn the line editor, the balance check, and the posting rules — the same rules run inside vouchers and invoices.
3. **Receipt and payment vouchers third** (`03-vouchers.md`): the most frequent daily movement on cash, and in essence ready-made entries built for you automatically.
4. **Financial reports fourth** (`04-financial-reports.md`): ledger, trial balance, balance sheet, income statement, and cash flow — the product of everything above.
5. **Financial controls fifth** (`05-financial-controls.md`): the full governance map — who posts, what is blocked, and how periods lock. Read it before going live.
6. **Year-end, assets, and reversal sixth** (`06-year-end-assets.md`): closing the year, the fixed asset register and depreciation, and correcting posted documents.
7. **Tax periods and filing seventh** (`07-vat-periods.md`): separating input tax from output tax, period states, and filing from entry legs.

## Access and permissions

Every screen in the module needs `accounting.view` to read. The remaining actions are separate:

| Permission | What it unlocks |
|---|---|
| `accounting.view` | View the tree, entries, vouchers, and all financial reports |
| `accounting.create` | Create a new account, entry, or voucher |
| `accounting.edit` | Edit drafts (posted documents are locked for everyone) |
| `accounting.delete` | Delete drafts |
| `accounting.post` | **Post** — turn a draft into an entry with financial effect (creates the entry and updates balances) |
| `accounting.own` | "My documents only" — filters lists to the user's own entries and vouchers |

**What each role sees:**

| Role | Access |
|---|---|
| `super_admin` / `admin` | Everything |
| `manager` (general manager) | View/create/edit/**post** |
| `accountant` | View/create/edit/**post** — the role built for daily accounting |
| `sales_rep` (sales representative) | No accounting access at all |
| `viewer` | Read only — no create, edit, or post |

## Accounting concepts applied in the module

- **Double entry:** every movement has two balanced sides — total debits equal total credits. The system enforces this on save and on post.
- **Draft → posted:** every accounting document (entry or voucher) is created as an editable, deletable **draft**, then **posted** to become final, uneditable, and reflected in reports.
- **Only posted entries count:** every financial report (trial balance, balance sheet, income statement, ledger) reads **posted** entries exclusively.
- **Opening balance:** entered from the chart of accounts as a balanced entry against the opening equity account, so opening balances appear in reports automatically with no special handling.
- **Audit log:** every create, edit, delete, and post is recorded with the user, the time, and the old and new values.

## Files in this section

| File | Content |
|---|---|
| `01-chart-of-accounts.md` | Chart of accounts: hierarchy, filters, adding an account with automatic code suggestion, rules |
| `02-journal-entries.md` | Journal entries: multi-line editor, balance check, duplicate guard, posting rules, numeric example |
| `03-vouchers.md` | Receipt and payment vouchers: fields, invoice linking, lifecycle, numeric examples |
| `04-financial-reports.md` | Ledger, trial balance, balance sheet, income statement, cash flow |
| `05-financial-controls.md` | Financial controls: permissions, atomic posting, posted finality, period locks, audit log, gates — with a complete cash sale example |
| `06-year-end-assets.md` | Year-end close (`CLS-YYYY`), fixed asset register with depreciation and disposal, true reversal (`REV-`) |
| `07-vat-periods.md` | Separating input tax `21302` from output tax `21301`, tax period states, filing from entry legs |

## Quick access matrix

| Screen | View | Create | Edit/delete | Post | Export |
|---|---|---|---|---|---|
| Chart of accounts | `accounting.view` | `accounting.create` | `accounting.edit` / `accounting.delete` | — | Excel |
| Journal entries | `accounting.view` | `accounting.create` | `accounting.edit` / `accounting.delete` (drafts only) | `accounting.post` | Print |
| Receipt and payment vouchers | `accounting.view` | `accounting.create` | `accounting.edit` / `accounting.delete` (drafts only) | `accounting.post` | Print |
| Ledger | `accounting.view` | — | — | — | Excel + PDF |
| Trial balance | `accounting.view` | — | — | — | Excel + PDF |
| Balance sheet | `accounting.view` | — | — | — | Excel + PDF |
| Income statement | `accounting.view` | — | — | — | Excel + PDF |
| Cash flow | `accounting.view` | — | — | — | — |

## Movement between modules — where your transactions land

A strange accounting figure is usually caused by a document from another module. Quick trace table:

| If you see... | Its usual source | To fix it |
|---|---|---|
| A customer balance that does not match their statement | A posted sales invoice or a receipt voucher | Review the customer's sales invoices and receipt vouchers |
| A supplier balance that rose suddenly | A posted purchase invoice | Review purchase invoices |
| An entry you did not enter by hand | Generated by a module: sales/purchases/POS/manufacturing/payroll | Review the source module's documents — do not try to edit its entry |
| Inventory valued differently from what you expect | Stock movements and adjustments | Review Inventory → Movements and Adjustments |

## Terms you will meet in the module

| Term | Meaning here |
|---|---|
| **Draft** | An unposted document — no effect on balances or reports |
| **Post** | Commit the document: creates the accounting entry, updates balances, and locks editing |
| **Running balance** | A cumulative balance in the ledger: each row shows the balance immediately after it |
| **As of date** | A point-in-time report accumulated from the start of the books through that day |
| **Opening balance** | The account balance when the system was first used — posted through the opening equity account |
| **0.01 tolerance** | The margin allowed in balance comparisons to absorb rounding differences |

## What is ready on first run

The system does not start empty — **default data** is created automatically:

| Ready item | Detail |
|---|---|
| A full chart of accounts | Five main types with their group and key detail accounts (cash, bank, receivables, capital, revenue, expenses...) |
| System accounts | The opening equity account for opening balances, plus the module link accounts |
| Document sequences | Automatic numbering for entries and vouchers with no manual input |
| Sample data (optional) | Entries, vouchers, and invoices to practise on — deleted before going live |

## Before going live — the accountant's checklist

1. Review the default chart of accounts, enable what fits your activity, and add your own detail accounts.
2. Enter the **opening balance** for each detail account (cash, banks, inventory, receivables, fixed assets...) — posted automatically through opening equity.
3. Confirm the **"Balanced"** indicator appears on the balance sheet after the opening entries.
4. Try a test receipt voucher and a test payment voucher on dummy accounts, then delete both before real use.
5. Read the trial balance — total debits must equal credits from the very first moment.

## Tips

- Start your day from the accounting home page `/accounting` — the cards take you straight to what you need.
- Serious errors in entries are corrected with a new **reversing** entry, not an edit — posted documents are final.
- Watch the balance indicator on the balance sheet after each large posting batch; "Balanced" means assets really equal liabilities plus equity.

## Frequently asked questions

| Question | Answer |
|---|---|
| Can I edit a posted entry? | No — by the module's design. Create a reversing entry and post it |
| Do drafts appear in reports? | No — every report reads posted entries exclusively |
| Why can't I edit a group account's balance? | Because it is computed automatically as the sum of its children — adjust balances through entries on the detail accounts |
| Where do I see a specific customer's balance? | The customer statement in the reports hub, or the ledger of the receivables account |
| I entered an opening balance and it does not appear in the report | Confirm the generated opening entry is posted, not a draft |
| How do I export a report? | The Excel or PDF button at the top of every report — it exports what is currently on screen with its filters |
| Is a receipt voucher a separate entry from the one it creates? | No — the voucher **generates** its entry on posting; never enter it by hand |
| Who holds posting rights in my company? | Anyone with `accounting.post` — usually the manager and the accountant (see the roles page) |
| I changed the report date and the numbers did not change | Confirm both comparison periods actually contain posted entries — an empty period shows zeros |
| Can accounting link to more than one currency? | Yes — vouchers accept a currency and an exchange rate, and the base-currency equivalent is stored (see the multicurrency section) |

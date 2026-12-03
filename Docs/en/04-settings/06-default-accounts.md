---
title: "Default Accounts — The Automatic Posting Map"
sidebarTitle: "Default Accounts"
description: "A table that binds every behavior in the system to an account in the chart of accounts — the foundation the automatic posting engine reads in every module."
slug: "en/04-settings/06-default-accounts"
group: "Settings"
language: "en"
created: 2026-09-12
version: "0.36.18"
author: "Ahmed Almaghz"
---

# Default Accounts — The Automatic Posting Map

![Default accounts screen](../assets/settings/default-accounts.png)

<Info>
When you post a sales invoice or close a shift, the system does not ask you "which account do I debit?" on every line.
It reads **Default Accounts**: a mapping table between each behavior in the system (sales, purchases, discounts, payroll, inventory)
and a GL account from the chart of accounts. This page is the product of the chart of accounts × the posting engine,
and it is **the most important settings page in the system** after the chart of accounts itself.
</Info>

- **Location:** Sidebar ← Settings ← Default Accounts
- **Route:** `/settings/default-accounts`
- **Permissions:** `settings.view` to view the table, `settings.edit` to change a binding or apply a template
- **Audit:** every binding change and every template application is written to the audit log

<Warning>
Changing a binding after posted entries exist **does not change the old entries**. The change applies to documents
posted from that moment onward. If you bound an account wrongly, correct it with manual adjustment entries — not by re-posting.
</Warning>

---

## How a sales invoice resolves to its accounts

This diagram is the core of the page: every journal line in any module follows the same path — look up a functional key,
read the account bound to it, then create the entry line. If a required key is missing, posting stops with an error
message instead of posting to a random default account.

```mermaid
flowchart TB
    A["Sales invoice: 10,000 + 1,500 tax"] --> B{"Read posting keys"}
    B --> C["default_debtors or the cash box"]
    B --> D["default_sales"]
    B --> E["default_vat_output"]
    B --> F["default_cogs + default_inventory"]
    C --> G["Debit 11,500"]
    D --> H["Credit 10,000"]
    E --> I["Credit 1,500"]
    F --> J["Debit cost / credit inventory"]
    G --> K["Balanced journal entry"]
    H --> K
    I --> K
    J --> K
    K --> L["General ledger → trial balance"]
```

### The full numeric example

A sales invoice worth **11,500 YER**, of which **1,500** is tax (net 10,000):

| Account | Source (key) | Debit | Credit |
|---|---|---|---|
| Accounts receivable — or the cash box on a cash invoice | `default_debtors` or the cash box account | 11,500 | |
| Sales | `default_sales` | | 10,000 |
| VAT payable | `default_vat_output` | | 1,500 |

On a cash invoice, the **selected cash box account** takes the place of receivables on the debit side — the customer
owes nothing. Cost of goods sold is recorded in two additional lines: debit `default_cogs` and credit
`default_inventory` for the cost of the items sold.

<Note>
If `default_sales` is bound to the wrong account, all your revenue — even from last year — goes to the wrong account,
and margin analysis becomes meaningless. Set this page **before** you start transacting, not after.
</Note>

---

## The screen: behaviors table

- **Purpose:** show every behavior in the system in one table with its binding status and current account
- **Immediate behavior:** changing the selection in the "Linked account" list **saves the binding instantly**, with no save button

### Table columns

| Column | Description |
|---|---|
| Function | The behavior name, with an icon: red circle = **required**, grey = optional |
| Status | A colored badge: "Linked" in green when an account is selected, "Required" in red when empty and required, "Optional" in grey when empty and not required |
| Linked account | A smart picker over the chart of accounts — changes save instantly |
| Current account | The code and name of the bound account, or "—" when nothing is bound |

<Warning>
The smart picker shows **leaf accounts only**. A summary account cannot accept entries and will not appear in the list —
this is correct behavior, not a fault.
</Warning>

---

## Key map: every key and its purpose

This table is the complete reference for every `default_accounts` key in the system. Required keys are
**posting blockers**: leaving one empty stops posting with "Required accounts not found in chart of accounts".

| Key | Function | Required | Usual account |
|---|---|---|---|
| `default_cash` | Default cash box | Yes | Cash on hand |
| `default_sales` | Sales revenue | Yes | Sales revenue |
| `default_cogs` | Cost of goods sold | Yes | Cost of sales (expense) |
| `default_inventory` | Inventory | Yes | Inventory (asset) |
| `default_debtors` | Customers — receivables | Yes | Accounts receivable |
| `default_creditors` | Suppliers — payables | Yes | Accounts payable |
| `default_vat_output` | VAT payable | Yes | VAT payable |
| `default_vat_input` | Purchase tax | Yes | VAT input |
| `default_salaries` | Salaries expense | Yes | Salaries expense |
| `default_sales_returns` | Sales returns | Yes | Returns account |
| `default_purchase_returns` | Purchase returns | Yes | Returns account |
| `default_salaries_payable` | Salaries payable | No | Payroll liability |
| `default_payroll_deductions` | Accrued deductions | No | Deductions liability |
| `default_eos_payable` | End-of-service payable | No | End-of-service liability |
| `default_eos_expense` | End-of-service expense | No | End-of-service expense |
| `default_leave_provision` | Leave provision | No | Leave provision |
| `default_discount_allowed` | Discount allowed | No | Discount allowed (contra-revenue) |
| `default_discount_received` | Discount received | No | Discount received (other income) |
| `default_price_variance` | Purchase price variance | No | Price variance |
| `default_exchange_difference` | Exchange rate difference | No | Currency difference |
| `default_inventory_shortage` | Inventory shortage | No | Inventory shortage |
| `default_inventory_surplus` | Inventory surplus | No | Inventory surplus |
| `default_wip` | Work in progress | No | WIP inventory |
| `default_finished_goods` | Finished goods inventory | No | Finished goods |
| `default_production_labor` | Production labor | No | Direct labor |
| `default_production_energy` | Production energy | No | Energy costs |
| `default_production_packaging` | Production packaging | No | Packaging costs |
| `default_production_other` | Other production costs | No | Other manufacturing costs |
| `default_production_loss` | Production losses | No | Production losses |
| `default_fixed_assets` | Fixed asset cost | No | Fixed assets — cost |
| `default_accumulated_depreciation` | Accumulated depreciation | No | Accumulated depreciation |
| `default_depreciation_expense` | Depreciation expense | No | Depreciation expense |
| `default_asset_disposal_gain` | Asset disposal gains | No | Disposal gains |
| `default_retained_earnings` | Retained earnings | No | Retained earnings |
| `default_opening_balance` | Opening balances | No | Opening equity |
| `default_shipping` | Shipping and freight | No | Freight expense |
| `default_rent` | Rent | No | Rent expense |
| `default_misc_expense` | Miscellaneous expenses | No | Miscellaneous expense |

<Note>
Two keys are requested **only when needed**: `default_discount_allowed` is required when the invoice carries a discount
greater than zero, and is not asked for otherwise; `default_discount_received` behaves the same on purchases. An invoice
with no discount posts on a map that contains no discount account at all.
</Note>

---

## Ready-made templates

Three buttons at the top of the page apply a complete template in one click and bind every function the template covers,
matching by **account code** in the standard chart of accounts.

| Button | Template | Covers | Suits |
|---|---|---|---|
| **Trading template** | `trading` | Sales, inventory, receivables, payroll, fixed assets, discounts | A business that buys and sells without manufacturing |
| **Manufacturing template** | `manufacturing` | All of the above + `default_wip`, `default_finished_goods`, labor, energy, packaging, production losses | A business that produces |
| **Services template** | `services` | Sales, receivables, payroll, discounts with no inventory accounts | A service business with no inventory |

<Warning>
Applying a template **replaces** the binding of every function the template covers and leaves functions outside the template
untouched. Review the table after every application, especially if you changed bindings manually beforehand.
</Warning>

<Info>
The template binds by searching for the **account code** (for example `41101` for sales and `21301` for VAT), so if your
chart uses different codes the template will not find the account and will not bind it — bind manually in that case, or
adjust the chart codes to match the template.
</Info>

---

## Step-by-step setup

<Steps>
  <Step title="Prepare the chart of accounts">
    Make sure the required accounts exist, are active, and are leaf accounts (not summary). You cannot bind a behavior to an account that does not exist.
  </Step>
  <Step title="Apply the right template">
    Settings ← Default Accounts ← choose "Trading", "Manufacturing", or "Services". A success message appears immediately.
  </Step>
  <Step title="Review the red badges">
    Every row with a "Required" status must be bound. Start there before the optional ones.
  </Step>
  <Step title="Adjust what does not fit your chart">
    Pick from the smart list by searching by name or code. Saving is instant on each selection.
  </Step>
  <Step title="Complete the accounts specific to your activity">
    Manufacturing: WIP, finished goods, and production elements. Fixed assets: cost, accumulated, and expense. Payroll: payable and end-of-service.
  </Step>
  <Step title="Check the last column">
    No required row should still show "—".
  </Step>
  <Step title="Try a test invoice">
    Post a small sales invoice and inspect the journal entry: every line must land on an account from this table, and total debit = total credit.
  </Step>
</Steps>

---

## Rules and common mistakes

<AccordionGroup>
  <Accordion title="What is the difference between this page and the tax account in VAT settings?" icon="percent">
    Posting reads **`default_vat_output` and `default_vat_input` from this page exclusively** — and that is what the VAT
    report builds on too. The account field in the tax type describes the type in the interface and reports, but it is not
    the posting source. So always set `default_vat_output/input`, and do not rely on the tax type account alone.
  </Accordion>

  <Accordion title="Why did the invoice stop posting after an edit?" icon="triangle-exclamation">
    Most likely you bound a required key to a summary account, or cleared a required key. The message reads
    "Required accounts not found". Rebind to an active leaf account.
  </Accordion>

  <Accordion title="Does an edit affect old entries?" icon="clock-rotate-left">
    No. Posted entries are stored with their account numbers. The change applies to new documents only.
    Correct the old ones with manual adjustment entries from the accounting module.
  </Accordion>

  <Accordion title="Why is the templates button missing?" icon="lock">
    Because you do not have `settings.edit`. Request the permission from the system administrator; the table remains
    viewable with `settings.view` alone.
  </Accordion>
</AccordionGroup>

| Message/Behavior | Cause | Fix |
|---|---|---|
| A red "Required" badge stays on a row | The function is required and no account is bound | Select an account from the "Linked account" list |
| The posted entry lands on a strange account | A wrong default binding (for example sales on an inventory account) | Fix the binding, and adjust old entries with adjustment entries |
| The smart list does not show a particular account | The account is a summary account, or belongs to another company | Select a leaf account from your company's chart |
| Applying the template changed bindings you added manually | The template replaces the bindings of the functions it covers | Reset the affected bindings after applying |
| "Discount allowed account is not configured" | The invoice carries a discount and `default_discount_allowed` is empty | Bind the discount allowed account — it is only requested when a discount exists |
| The templates button is not visible | You do not have `settings.edit` | Request the permission from the system administrator |

---

## Tips

- **Apply the template first, then adjust:** faster and less error-prone than binding manually from scratch, and the template covers 30 keys or more.
- **Bind payroll and end-of-service before the first run:** payroll entries are built on `default_salaries`, `default_salaries_payable`, and `default_eos_*` together.
- **Inspect one entry from each module** after setup (invoice, return, receipt voucher, payroll run) — the cheapest check and the fastest way to catch a wrong binding.
- **Keep a screenshot of the table** once it settles; a quick reference when reviewing a strange entry later.
- **After any bulk change** open the audit log and confirm the changes are under your account alone.

---

<CardGroup cols={2}>
  <Card title="Chart of Accounts" icon="sitemap" href="/en/06-accounting/01-chart-of-accounts">
    The accounts you bind here — start there if they are not set up yet.
  </Card>
  <Card title="Journal Entries" icon="file-invoice" href="/en/06-accounting/02-journal-entries">
    How these accounts appear in a journal entry and how its balance is reviewed.
  </Card>
  <Card title="Posting and Validation" icon="list-check" href="/en/06-accounting/05-financial-controls">
    The control rules that prevent unbalanced entries or entries on summary accounts.
  </Card>
  <Card title="Sales Invoice" icon="receipt" href="/en/08-sales/02-invoices">
    The live example that reads these keys on every posting.
  </Card>
</CardGroup>

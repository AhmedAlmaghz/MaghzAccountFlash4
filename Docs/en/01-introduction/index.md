---
title: "System Overview"
sidebarTitle: "System Introduction"
description: "What MaghzAccountPro is, how to think about it, and the four accounting concepts you need as a non-accountant."
slug: "en/01-introduction/index"
group: "Start Here"
language: "en"
created: 2026-09-13
version: "0.36.19"
author: "Ahmed Almaghz"
---

# System Overview

<Info>
**MaghzAccountPro** is an enterprise resource planning system covering the full accounting and commercial cycle: from the
sales invoice to the statement of financial position. It targets small and medium businesses in the Arab world, with an interface
built **Arabic-first** and running fully right-to-left.
</Info>

## Why this system in particular?

Four design decisions explain everything you will see on screen:

| Decision | What it means in practice |
|---|---|
| **One real database** | PostgreSQL (server) or PGlite (embedded) — same schema and same queries |
| **Posting is the event** | Nothing affects accounts or inventory before posting. A draft is always safe |
| **Protection at the route level** | Hiding a menu item is not security. Every page checks its permission even if you type the address |
| **Arabic is not a translation** | The interface is RTL from the ground up: numbers, tables, charts, printing, PDF |

---

## The fourteen modules

<CardGroup cols={2}>
  <Card title="Accounting" icon="calculator" href="/en/06-accounting/index">
    Ready IFRS chart of accounts, journal entries, receipt and payment vouchers, four financial statements, fixed assets, year-end closing.
  </Card>
  <Card title="Sales and Purchases" icon="shopping-cart" href="/en/08-sales/index">
    Invoices, quotations, returns, purchase orders — with atomic inventory and accounting effect at posting.
  </Card>
  <Card title="Inventory" icon="package" href="/en/07-inventory/index">
    Products with multiple units, warehouses, movements, multi-item adjustments, three valuation methods.
  </Card>
  <Card title="Point of Sale" icon="scan-barcode" href="/en/10-pos/index">
    Full-screen cashier, barcode and touch, shifts and Z report, cash, credit, and split payment.
  </Card>
  <Card title="Manufacturing" icon="factory" href="/en/11-manufacturing/index">
    Bills of materials, work orders, moving weighted average, production cost variance analysis.
  </Card>
  <Card title="Human Resources" icon="users" href="/en/12-hr/index">
    Departments, employees, attendance, leave, payroll with configurable components, end of service.
  </Card>
  <Card title="Customer Relations" icon="heart-handshake" href="/en/13-crm/index">
    Leads, opportunities with stages, tasks and activities, conversion and pipeline reports.
  </Card>
  <Card title="The Maghz AI Agent" icon="bot" href="/en/15-ai-assistant/index">
    Ask in Arabic and let it execute — every write passes a confirmation card before it runs.
  </Card>
</CardGroup>

---

## Four concepts that make you confident

You do not need to be an accountant. These four concepts alone are enough to understand every screen.

### 1. Double-entry

Every financial transaction has two sides that are always equal: **debit** and **credit**. Picture a two-pan scale — whatever goes on one pan must be balanced by something on the other.

```mermaid
flowchart TB
    S["Sales invoice 17,250 YER"] --> D["Debit: receivables 17,250"]
    S --> C["Credit: sales revenue 15,000"]
    S --> V["Credit: tax payable 2,250"]
    D --> B{"Debit = credit?"}
    C --> B
    V --> B
    B -->|"Yes"| OK["Posting accepted"]
    B -->|"No"| NO["System refuses"]
    style OK fill:#d1fae5,stroke:#0b7a5e,color:#064e3b
    style NO fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
```

Total debit = total credit = **17,250, always**. That is why an amount can never "disappear" between screens.

### 2. Debit and credit — without memorizing

The words "debit" and "credit" do not mean "increase" and "decrease"; their meaning depends on the **account type**:

| Account type | Examples | When does it increase? | When does it decrease? |
|---|---|---|---|
| **Assets** | Cash, receivables, inventory | Debit (something comes in) | Credit (something goes out) |
| **Liabilities** | Payables, tax payable | Credit (it grows) | Debit (we pay) |
| **Revenue** | Sales | Credit (we sell) | Debit (a return) |
| **Expenses** | Salaries, rent, electricity | Debit (we incur) | Credit (a correction) |

<Tip>
**One practical rule is enough:** assets and expenses increase with debit; liabilities and revenue increase with credit.
The system applies this automatically at posting — you only write a manual entry for adjustments.
</Tip>

### 3. Draft versus posted

| State | Meaning | What can you do? |
|---|---|---|
| **Draft** | Saved but **not recorded in the books** — no effect on accounts or inventory | Edit everything, delete, then post |
| **Posted** | Officially recorded — the journal entry exists and inventory has moved | No editing of amounts — correct with a reversing document |

<Warning>
**Posting is what creates the accounting entry.** An invoice in draft does not appear in the trial balance, does not affect the customer balance, and does not take quantity out of inventory.
</Warning>

### 4. Cash, credit, and split

| Payment type | Immediately | Later |
|---|---|---|
| **Cash** | Enters the cash box with the invoice | No outstanding balance on the customer |
| **Credit** | Increases the customer balance in **receivables** | Collected with a **receipt voucher** |
| **Split** | Part in cash, the rest on the customer balance | The remainder is collected with a receipt voucher |

A **receipt voucher** records your collection from a customer, and a **payment voucher** records your payment to a supplier or for an expense. Both create a journal entry when posted.

---

## "Where do I find it?" table

| Daily task | Full path |
|---|---|
| I sell and want a fast invoice | Sidebar ← **Point of Sale** ← Cashier screen |
| Credit sales invoice | Sidebar ← **Sales** ← Sales invoices |
| I collected from a customer | Sidebar ← **Accounting** ← Receipt vouchers |
| I paid a supplier or an expense | Sidebar ← **Accounting** ← Payment vouchers |
| I bought goods | Sidebar ← **Purchases** ← Purchase invoices |
| I added a product | Sidebar ← **Inventory** ← Products |
| Stock balance of an item | Sidebar ← **Inventory** ← Stock |
| Who has not paid me? | Sidebar ← **Reports** ← Customer statement |
| Who do I owe? | Sidebar ← **Reports** ← Supplier statement |
| Monthly profitability | Sidebar ← **Accounting** ← Income statement |
| An employee salary | Sidebar ← **HR** ← Payroll |
| A new user or permissions | Sidebar ← **Settings** ← Users / Roles |
| I changed the tax rate | Sidebar ← **Settings** ← Value added tax |
| A backup | Sidebar ← **Settings** ← Backup |
| Physical count of a warehouse | Sidebar ← **Inventory** ← Adjustments |

---

## Security and data isolation

| Principle | What it means for you |
|---|---|
| **Company isolation** | Every query is scoped to your active company — data from one business never crosses into another |
| **Permissions (RBAC)** | Every operation is checked before it runs: view, create, edit, post, delete, export |
| **Audit log** | Sign-in, sign-out, and sensitive operations are recorded with old and new values |
| **Managed sessions** | Every session has a token and an expiry — an administrator can view active sessions and end them |
| **Automatic sign-out** | The session expires after a set idle period |

---

## Language and design

- **Arabic-first:** the interface is fully RTL, with instant switching to English from the user menu.
- **Light and dark mode:** toggled from the header and saved per user.
- **Fonts:** Cairo for Arabic and Inter for English, with an optional custom theme.
- **Document numbers:** consistent prefixes make documents easy to tell apart — the full table is in [Documentation conventions](/en/CONVENTIONS).

| Prefix | Document | Prefix | Document |
|---|---|---|---|
| `INV-` | Sales invoice | `POS-` | POS receipt |
| `PINV-` | Purchase invoice | `WO-` | Work order |
| `QOT-` | Quotation | `ADJ-` | Stock adjustment |
| `PO-` | Purchase order | `TRF-` | Stock transfer |
| `SR-` | Sales return | `CUS-` | Customer |
| `PR-` | Purchase return | `PRD-` | Product |

---

## Where to go next

<CardGroup cols={2}>
  <Card title="Installation" icon="download" href="/en/02-getting-started/01-installation">
    Runtime requirements on desktop and in the browser.
  </Card>
  <Card title="First-run wizard" icon="wand-2" href="/en/02-getting-started/02-first-run-wizard">
    From an empty database to a ready company in four steps.
  </Card>
  <Card title="Your first complete cycle" icon="play" href="/en/02-getting-started/04-quick-start">
    Invoice → posting → entry → financial statement.
  </Card>
  <Card title="The general interface" icon="layout-dashboard" href="/en/03-interface/index">
    Sidebar, global search, appearance, keyboard shortcuts.
  </Card>
</CardGroup>

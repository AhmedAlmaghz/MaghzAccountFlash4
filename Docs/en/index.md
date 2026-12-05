---
title: "User Guide — MaghzAccountPro"
sidebarTitle: "Overview"
description: "The official guide for MaghzAccountPro v0.36.21 — an integrated ERP accounting system with an Arabic-first interface, IFRS-compliant double-entry accounting, and an AI agent that executes tasks."
slug: "en/index"
group: "Start Here"
language: "en"
created: 2026-09-13
version: "0.36.21"
author: "Ahmed Almaghz"
---

# User Guide — MaghzAccountPro

<Info>
**Version v0.36.21** · An enterprise resource planning (ERP) system for small and medium businesses in the Arab world.
IFRS-compliant double-entry accounting, flexible VAT for four tax jurisdictions, multi-currency, point of sale,
manufacturing, human resources, and an AI agent named **"Maghz"** that executes tasks inside the system after your approval.
</Info>

<CardGroup cols={2}>
  <Card title="New to the system?" icon="rocket" href="/en/02-getting-started/04-quick-start">
    Five steps from installation to your first posted invoice — with a full worked cycle in numbers.
  </Card>
  <Card title="Looking for a specific procedure?" icon="search" href="/en/01-introduction/index">
    The "Where do I find it?" table gets you to the right screen in one line.
  </Card>
  <Card title="Accounting terminology?" icon="book-open" href="/en/99-appendix/01-glossary">
    A unified dictionary that explains every term exactly as it appears in the interface.
  </Card>
  <Card title="Stuck on a problem?" icon="life-buoy" href="/en/99-appendix/04-troubleshooting">
    A table of messages as the system displays them, with the cause and the fix for each.
  </Card>
</CardGroup>

---

## Documentation status

This guide matches the **source code** of release `v0.36.21` — it describes no planned features and leaves no shipped feature undocumented.

| Area | Status |
|---|---|
| Application version | `v0.36.21` (source of truth: `package.json`) |
| Modules | **14** operational modules |
| Report pages | **30** reports in the reports hub |
| Permissions | **56** permissions in 12 groups |
| Languages | Arabic (default) and English — identical key for key |
| Screenshots | **104** screenshots captured from the live application at Retina 2× |
| Training examples | **10** solved examples verified arithmetically |

---

## The fourteen modules

Every module owns one clear scope, with its own pages, permissions, and documents.

| # | Module | What it gives you |
|---|---|---|
| 01 | **Core** | System setup, company, currencies, database |
| 02 | **Authentication** | Users, roles, permissions, sessions, audit log |
| 03 | **Settings** | Company, branches, tax, sequences, default accounts, backup |
| 04 | **Accounting** | Chart of accounts, journal entries, vouchers, financial statements, assets, closing |
| 05 | **Inventory** | Products, warehouses, stock, movements, adjustments, valuation |
| 06 | **Sales** | Customers, invoices, quotations, returns |
| 07 | **Purchases** | Suppliers, invoices, purchase orders, returns |
| 08 | **Manufacturing** | Bills of materials, work orders, costs, variances |
| 09 | **HR** | Departments, employees, attendance, leave, payroll, end of service |
| 10 | **CRM** | Leads, opportunities, tasks, activities |
| 11 | **Reports** | Dashboard, reports hub, custom report builder |
| 12 | **AI Agent** | The "Maghz" assistant: chat, tools, batches, write confirmation |
| 13 | **Point of Sale** | Cashier screen, shifts, Z report, split payment |
| 14 | **Tax** | Multi-country engine, tax periods, VAT return |

---

## Reading paths by role

Do not read the whole guide. Pick your path.

<Tabs>
  <Tab title="Manager / Owner">
    <Steps>
      <Step title="Understand the system" href="/en/01-introduction/index">
        The four concepts that make you confident on every screen.
      </Step>
      <Step title="Set up the foundation" href="/en/04-settings/01-company">
        Company, branches, currency, tax, default accounts.
      </Step>
      <Step title="Watch the numbers" href="/en/14-reports/01-dashboard">
        The dashboard and the 30-report hub.
      </Step>
    </Steps>
  </Tab>
  <Tab title="Accountant">
    <Steps>
      <Step title="Chart and entries" href="/en/06-accounting/01-chart-of-accounts">
        Chart of accounts, journal entries, vouchers.
      </Step>
      <Step title="Financial statements" href="/en/06-accounting/04-financial-reports">
        Trial balance, balance sheet, income statement, cash flows.
      </Step>
      <Step title="Controls and closing" href="/en/06-accounting/05-financial-controls">
        Governance, periods, tax, year-end closing.
      </Step>
    </Steps>
  </Tab>
  <Tab title="Cashier">
    <Steps>
      <Step title="Open your shift" href="/en/10-pos/02-shifts">
        Open the shift, starting balance, Z report at close.
      </Step>
      <Step title="Sell" href="/en/10-pos/01-terminal">
        Barcode or touch, cash, credit, or split.
      </Step>
    </Steps>
  </Tab>
  <Tab title="Warehouse keeper">
    <Steps>
      <Step title="Products" href="/en/07-inventory/01-products">
        Multiple units, barcode, reorder thresholds.
      </Step>
      <Step title="Counts and adjustments" href="/en/07-inventory/03-adjustments">
        Multi-item adjustment with an automatically calculated difference.
      </Step>
    </Steps>
  </Tab>
  <Tab title="Sales representative">
    <Steps>
      <Step title="The customer" href="/en/08-sales/01-customers">
        Balances, credit limits, account statement.
      </Step>
      <Step title="Invoice and quotation" href="/en/08-sales/02-invoices">
        From quotation to posted invoice.
      </Step>
    </Steps>
  </Tab>
</Tabs>

---

## Six golden rules

These rules explain **why** the system behaves as it does. Once you understand them, you do not need to memorize the rest of the guide.

<CardGroup cols={2}>
  <Card title="1. Draft before posting" icon="file-pen">
    Every financial document starts as a **draft**: editable, deletable, with no accounting effect. After **posting** it becomes read-only and creates its entry. Corrections are made with a reversing document, never by editing the past.
  </Card>
  <Card title="2. Balance cannot be broken" icon="scale">
    Every posted transaction has a balanced entry (debit = credit). If the balance is off, the system refuses to post — an amount can never "disappear" between screens.
  </Card>
  <Card title="3. Inventory moves automatically" icon="boxes">
    Posting a sales invoice lowers stock, a purchase raises it, and returns and adjustments mirror that. Inventory is always held **in the base unit**.
  </Card>
  <Card title="4. A hidden menu is not protection" icon="shield-check">
    Every page is protected by its permission at the **route** level, not the menu. What you do not own you cannot reach, even if you know the address.
  </Card>
  <Card title="5. Everything is logged" icon="scroll-text">
    Sign-in, settings changes, posting, deletion — all of it lands in the **audit log** with old and new values.
  </Card>
  <Card title="6. Maghz never writes without permission" icon="bot">
    Every write the assistant proposes appears as a confirmation card with a summary. Nothing executes without your explicit approval.
  </Card>
</CardGroup>

---

## Document lifecycle

```mermaid
flowchart LR
    A["Draft"] -->|"Post"| B["Posted"]
    A -.->|"Edit / delete"| A
    B -->|"Reversing document"| C["Reversed"]
    B -.->|"Read only"| B
    style A fill:#f1f5f9,stroke:#94a3b8,color:#0f172a
    style B fill:#d1fae5,stroke:#0b7a5e,color:#064e3b
    style C fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
```

<Warning>
**There is no separate "final save".** The **Posted** state is the document's official proof. You do not need to keep a PDF copy "just in case" — the system preserves the state, the entry, and the audit log.
</Warning>

---

## Where to go next

<CardGroup cols={3}>
  <Card title="Install and run" icon="download" href="/en/02-getting-started/01-installation">
    Desktop, browser, or mobile — and the requirements for each.
  </Card>
  <Card title="Your first business cycle" icon="play" href="/en/02-getting-started/04-quick-start">
    From invoice to financial statement in one session.
  </Card>
  <Card title="Solved examples" icon="graduation-cap" href="/en/Examples/index">
    Ten complete businesses with their numbers, entries, and statements.
  </Card>
</CardGroup>

---

<Note>
**Maintaining this guide.** The guide version always matches `package.json`. Any feature change must be reflected in both the Arabic and English editions, preserving structure, image paths, and the terminology table in [Documentation conventions](/en/CONVENTIONS). The full history is in the [Changelog](/en/CHANGELOG).
</Note>

---
title: "Settings"
sidebarTitle: "Settings"
description: "Company, branches, currencies, tax, numbering, classifications, and default accounts — the foundation before any transaction."
slug: "en/04-settings/index"
group: "Settings"
language: "en"
created: 2026-09-12
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Settings

<Info>
**Settings are the foundation every other module stands on.** Before you issue your first invoice or record your first
journal entry, the company data, currencies, tax, and default accounts must be configured — because sales, purchases,
inventory, HR, and POS all **read their settings from here**.
</Info>

- **Location:** Sidebar ← Settings
- **Landing page:** `/settings` opens the Company Information page automatically
- **Every change is logged** in the audit log with the user, time, and old/new value

<Warning>
**Do not start working on real data before finishing initial setup.** Changing default accounts after posted entries
exist **does not change the old entries** — the change applies to new documents only.
</Warning>

---

## Access and permissions

Every settings page falls under the module's `settings.*` permissions:

| Permission | What it allows |
|---|---|
| `settings.view` | View settings pages |
| `settings.create` | Add new records (currency, branch, tax type, cash box...) |
| `settings.edit` | Edit records and saved settings |
| `settings.delete` | Delete records and reset the configuration |

| Role | Access |
|---|---|
| `super_admin` | Everything, unrestricted |
| `admin` | All settings pages |
| `manager` | View and edit according to the permissions granted |
| `accountant` | View + what relates to accounts (default accounts, tax) |
| `sales_rep` / `viewer` | View only (if granted `settings.view`) |

<Note>
Sensitive buttons (add/edit/delete) are **hidden automatically** from those without the permission — they do not appear
disabled. If a button you expect is missing, the cause is usually a missing permission, not a system fault.
</Note>

---

## Recommended initial setup order

For a new business, follow this order **exactly** — each step depends on the one before it:

<Steps>
  <Step title="Company information">
    Logo, name, calendar, decimal places — the foundation visible on every printed document.
  </Step>
  <Step title="Currencies">
    The base currency plus any secondary currencies. Company data needs a default currency, and invoices need exchange rates.
  </Step>
  <Step title="VAT">
    A 15% type + the tax account. Invoices pull the default rate from here.
  </Step>
  <Step title="Document numbering">
    Prefixes and starting numbers. Invoices and vouchers pull their numbers from the sequences.
  </Step>
  <Step title="Classifications">
    Product types and categories + units of measure. Product entry requires them.
  </Step>
  <Step title="Cash boxes">
    Bind each drawer to a GL account. POS, cash invoices, and receipt vouchers need them.
  </Step>
  <Step title="Default accounts">
    Apply a trading, manufacturing, or services template. Automatic posting uses these accounts.
  </Step>
</Steps>

After the seven steps, create users and roles, then start entering real data (customers, suppliers, products).

```mermaid
flowchart LR
    A[Company information] --> B[Currencies]
    B --> C[Tax]
    C --> D[Numbering]
    D --> E[Classifications]
    E --> F[Cash boxes]
    F --> G[Default accounts]
    G --> H[Users and roles]
    H --> I[Real data]
```

---

## Settings page index

### Organization and localization

| Page | Route | Permission | Guide |
|---|---|---|---|
| Company information | `/settings/company` | `settings.view` / `settings.edit` | [Company information](/en/04-settings/01-company) |
| Branches | `/settings/branches` | `settings.*` | [Branches and currencies](/en/04-settings/02-branches-currencies) |
| Currencies | `/settings/currencies` | `settings.*` | [Branches and currencies](/en/04-settings/02-branches-currencies) |
| Document numbering | `/settings/document-sequences` | `settings.view` / `settings.edit` | [Document numbering](/en/04-settings/04-document-sequences) |

### Finance and tax

| Page | Route | Permission | Guide |
|---|---|---|---|
| VAT | `/settings/vat` | `settings.*` | [VAT](/en/04-settings/03-vat) |
| Default accounts | `/settings/default-accounts` | `settings.view` / `settings.edit` | [Default accounts](/en/04-settings/06-default-accounts) |
| Cash boxes | `/settings/cash-boxes` | `settings.*` | [Classifications](/en/04-settings/05-classifications) |
| Cost centers | `/settings/cost-centers` | `settings.*` | [Classifications](/en/04-settings/05-classifications) |

### Inventory and products

| Page | Route | Permission | Guide |
|---|---|---|---|
| Product types | `/settings/product-types` | `settings.*` | [Classifications](/en/04-settings/05-classifications) |
| Product categories | `/settings/product-categories` | `settings.*` | [Classifications](/en/04-settings/05-classifications) |
| Units of measure | `/settings/units` | `settings.*` | [Classifications](/en/04-settings/05-classifications) |

### HR and system

| Page | Route | Permission | Guide |
|---|---|---|---|
| HR policies | `/settings/hr-policies` | `settings.view` / `settings.edit` | [HR settings](/en/04-settings/07-hr-settings) |
| Payroll components | `/settings/payroll-components` | `settings.*` | [HR settings](/en/04-settings/07-hr-settings) |
| Backup | `/settings/backup` | `settings.create` / `settings.edit` | [Backup and database](/en/04-settings/08-backup-database) |
| Database | `/settings/database` | `settings.edit` | [Backup and database](/en/04-settings/08-backup-database) |
| Reset setup | `/settings/reset` | `settings.delete` | [Backup and database](/en/04-settings/08-backup-database) |
| Appearance and themes | `/settings/themes` | `settings.view` | [Interface overview](/en/03-interface/index) |
| About | `/settings/about` | — | — |

<Note>
**Pages inside the settings group but documented in their own guides:** users (`/settings/users`), roles (`/roles`),
and the audit log (`/audit-logs`) — in the [Users and Roles guide](/en/05-users-roles/index). AI assistant settings
(`/settings/ai`) are in the [Assistant guide](/en/15-ai-assistant/index) under the `ai.settings` permission.
</Note>

---

![About — version, build channel, and the manual update check](../assets/settings/about.png)

## Rules you cannot break

<AccordionGroup>
  <Accordion title="The audit log has no exceptions" icon="clock-rotate-left">
    Every create, edit, or delete in settings is written to the audit log — without exception.
    Review it from: Settings ← Audit Log. It is your only record when the question is "who changed this?"
  </Accordion>

  <Accordion title="Company isolation is absolute" icon="building">
    Every settings record is tied to a `company_id`. If you run more than one business, each has its own
    complete and independent settings. Data never leaks from one company to another.
  </Accordion>

  <Accordion title="The base currency cannot be deleted" icon="coins">
    The currency set as default (star) cannot be deleted, and all financial reports are aggregated in it.
    To change it, set another currency as default first.
  </Accordion>

  <Accordion title="Default accounts: change them before transacting" icon="sitemap">
    Changing them after posted entries exist does not change the old entries — the change applies to new documents only.
    If you get it wrong, correct it with manual adjustment entries, not by re-posting.
  </Accordion>

  <Accordion title="Test on a demo company first" icon="flask">
    When unsure of a setting's impact, try it on a demo company, then apply it to production data.
    That is faster than trying to undo the effect of a wrong setting on real entries.
  </Accordion>
</AccordionGroup>

---

## Tips

- **Start with the default accounts template** that fits your activity, then adjust what you need — far faster than binding manually line by line.
- **Use the "Preview" button** in document numbering before issuing invoices, to confirm the shape of the final number.
- **Take a backup right after initial setup** — that gives you a "safe point" you can return to.
- **Review** [Multi-currency](/en/16-multicurrency/index) before dealing in a non-base currency — the exchange rate rule is documented there with examples.
- **Every page above has its own guide** with field tables, numeric examples, and common mistakes — do not start a sensitive edit before reading its file.

---

<CardGroup cols={2}>
  <Card title="Company Information" icon="building" href="/en/04-settings/01-company">
    Logo, name, calendar, and decimal places.
  </Card>
  <Card title="VAT" icon="percent" href="/en/04-settings/03-vat">
    The default rate and the tax account used in entries.
  </Card>
  <Card title="Default Accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    The backbone of automatic posting.
  </Card>
  <Card title="Backup" icon="database" href="/en/04-settings/08-backup-database">
    Protect your data before you need it.
  </Card>
</CardGroup>

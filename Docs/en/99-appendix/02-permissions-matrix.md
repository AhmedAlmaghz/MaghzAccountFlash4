---
title: "Permissions Matrix — 56 Permissions × 12 Groups × 6 Roles"
sidebarTitle: "Permissions Matrix"
description: "The complete reference table of what each role can do in every module, with the \"own documents\" permission and the rule that permissions belong to roles, not users."
slug: "en/99-appendix/02-permissions-matrix"
group: "Appendices"
language: "en"
created: 2026-09-12
version: "0.52.0"
author: "Ahmed Almaghz"
---

# Permissions Matrix — 56 Permissions × 12 Groups × 6 Roles

![Roles and permissions screen](../assets/users-roles/roles-list.png)

<Info>
Every button you see, or do not see, is decided by one line on this page. The system follows the **RBAC** model: a permission is a string such as `sales.create`, checked before every operation, always written `module.action`. Read this table when someone asks "why can't I see this?" — the answer is here most of the time. Use `Ctrl + K` to jump quickly to any page below.
</Info>

<Warning>
Permissions are granted **to roles only, never to a user directly**. There is no per-permission checkbox inside a user card. To give someone a permission, add them to a role that holds it, or copy a role into a custom one, then reassign the user.
</Warning>

## Permission anatomy

A permission = `module` + a dot + `action`. Six actions recur, plus module-specific ones. The total is **59 permissions** in **12 groups**, and each module holds the actions its document cycle needs.

| Action | Meaning | Note |
|---|---|---|
| `view` | See the module, its lists, and its reports | Allows no edits |
| `own` | Restrict viewing and editing to **the user's own documents** | Comes **instead of** `view`, not with it |
| `create` | Add a new document or record | Shows the "create" button |
| `edit` | Modify existing records, including drafts | Does not permit posting |
| `delete` | Delete — in practice drafts only | A posted document is never deleted |
| `post` | Post: create the accounting entry and the stock movement | Deliberately separate from `edit` |

### Permission distribution across groups

| Group | Module | Count |
|---|---|---|
| Core | `core` | 2 |
| Accounting | `accounting` | 6 |
| Inventory | `inventory` | 6 |
| Sales | `sales` | 6 |
| Point of sale | `pos` | 4 |
| Purchases | `purchases` | 6 |
| Manufacturing | `manufacturing` | 6 |
| Human resources | `hr` | 6 |
| Customer relations | `crm` | 5 |
| Reports | `reports` | 3 |
| Settings | `settings` | 7 |
| AI assistant | `ai` | 2 |
| **Total** | **12 groups** | **59** |

**Which modules have `post`?** Every module where posting a document produces an accounting or stock effect: accounting, inventory, sales, POS, purchases, manufacturing, and HR. CRM documents create neither an entry nor a stock movement, and reports and settings are not document modules at all.

**Module-specific actions beyond the six:** `reports.view/export/custom`, `settings.view/create/edit/delete/users/roles/audit_log`, `ai.use/settings`, and `core.view/edit`. Note the POS naming: `pos.create` shows as "Sell" in the interface, `pos.post` as "Pay/Post", and `pos.own` as "My shifts only" — the key is one, the meaning is narrower than "view". POS has **no `edit`/`delete`** at all: an invoice is created and posted, and a correction is a return rather than an edit.

```mermaid
flowchart LR
    P["Permission string"] --> M["Module — 12 groups"]
    P --> A["Action"]
    M --> EX["Example: sales"]
    A --> EX2["Example: create"]
    EX --> STR["sales.create"]
    EX2 --> STR
    STR --> G["Checked before every button and operation"]
```

---

## The six roles

| Role | Description | Evaluation rule |
|---|---|---|
| `super_admin` | Top system administrator | Holds **every** permission always, granted automatically and never revoked |
| `admin` | Administrator | Every permission **except** `core.edit` |
| `manager` | General manager | Broad operation without deletion and without user management |
| `accountant` | Accountant | Full accounting, inventory and manufacturing viewing, and sales and purchase editing |
| `sales_rep` | Sales representative | Sales, POS, and CRM on their own documents only |
| `viewer` | Viewer | View only, with no create, edit, or export |

```mermaid
flowchart TB
    SA["super_admin — every permission"] --> AD["admin — everything except core.edit"]
    AD --> MG["manager — operation without deletion"]
    MG --> AC["accountant — accounting plus sales and purchase editing"]
    AC --> SR["sales_rep — sales, POS, and CRM on own documents"]
    SR --> VW["viewer — view only"]
```

<Note>
`admin` does not hold `core.edit`, deliberately: `core.edit` covers root system settings and is granted only to `super_admin`. Every other permission on this page is held by `admin` automatically, with no assignment.
</Note>

---

## The full matrix

✓ = granted by default. `own` = restricted to the user's documents. — = not granted. The 56 rows are grouped by module.

| Module | Permission | super_admin | admin | manager | accountant | sales_rep | viewer |
|---|---|:-:|:-:|:-:|:-:|:-:|:-:|
| **System** | `core.view` | ✓ | ✓ | ✓ | ✓ | — | ✓ |
|  | `core.edit` | ✓ | — | — | — | — | — |
| **Accounting** | `accounting.view` | ✓ | ✓ | ✓ | ✓ | — | ✓ |
|  | `accounting.create` | ✓ | ✓ | ✓ | ✓ | — | — |
|  | `accounting.edit` | ✓ | ✓ | ✓ | ✓ | — | — |
|  | `accounting.delete` | ✓ | ✓ | — | — | — | — |
|  | `accounting.post` | ✓ | ✓ | ✓ | ✓ | — | — |
|  | `accounting.own` | ✓ | ✓ | — | — | — | — |
| **Inventory** | `inventory.view` | ✓ | ✓ | ✓ | ✓ | — | ✓ |
|  | `inventory.create` | ✓ | ✓ | ✓ | — | — | — |
|  | `inventory.edit` | ✓ | ✓ | ✓ | — | — | — |
|  | `inventory.delete` | ✓ | ✓ | — | — | — | — |
|  | `inventory.post` | ✓ | ✓ | ✓ | ✓ | — | — |
|  | `inventory.own` | ✓ | ✓ | — | — | ✓ | — |
| **Sales** | `sales.view` | ✓ | ✓ | ✓ | ✓ | — | ✓ |
|  | `sales.create` | ✓ | ✓ | ✓ | ✓ | ✓ | — |
|  | `sales.edit` | ✓ | ✓ | ✓ | ✓ | ✓ | — |
|  | `sales.delete` | ✓ | ✓ | — | — | — | — |
|  | `sales.post` | ✓ | ✓ | ✓ | — | — | — |
|  | `sales.own` | ✓ | ✓ | — | — | ✓ | — |
| **POS** | `pos.view` | ✓ | ✓ | ✓ | — | — | ✓ |
|  | `pos.create` | ✓ | ✓ | ✓ | — | ✓ | — |
|  | `pos.post` | ✓ | ✓ | ✓ | — | ✓ | — |
|  | `pos.own` | ✓ | ✓ | — | — | ✓ | — |
| **Purchases** | `purchases.view` | ✓ | ✓ | ✓ | ✓ | — | ✓ |
|  | `purchases.create` | ✓ | ✓ | ✓ | ✓ | — | — |
|  | `purchases.edit` | ✓ | ✓ | ✓ | ✓ | — | — |
|  | `purchases.delete` | ✓ | ✓ | — | — | — | — |
|  | `purchases.post` | ✓ | ✓ | ✓ | ✓ | — | — |
|  | `purchases.own` | ✓ | ✓ | — | — | — | — |
| **Manufacturing** | `manufacturing.view` | ✓ | ✓ | ✓ | ✓ | — | ✓ |
|  | `manufacturing.create` | ✓ | ✓ | ✓ | — | — | — |
|  | `manufacturing.edit` | ✓ | ✓ | ✓ | — | — | — |
|  | `manufacturing.delete` | ✓ | ✓ | — | — | — | — |
|  | `manufacturing.post` | ✓ | ✓ | ✓ | — | — | — |
|  | `manufacturing.own` | ✓ | ✓ | — | — | — | — |
| **HR** | `hr.view` | ✓ | ✓ | ✓ | — | — | — |
|  | `hr.create` | ✓ | ✓ | ✓ | — | — | — |
|  | `hr.edit` | ✓ | ✓ | ✓ | — | — | — |
|  | `hr.delete` | ✓ | ✓ | — | — | — | — |
|  | `hr.post` | ✓ | ✓ | ✓ | — | — | — |
|  | `hr.own` | ✓ | ✓ | — | — | — | — |
| **CRM** | `crm.view` | ✓ | ✓ | ✓ | — | — | — |
|  | `crm.create` | ✓ | ✓ | ✓ | — | ✓ | — |
|  | `crm.edit` | ✓ | ✓ | ✓ | — | ✓ | — |
|  | `crm.delete` | ✓ | ✓ | — | — | — | — |
|  | `crm.own` | ✓ | ✓ | — | — | ✓ | — |
| **Reports** | `reports.view` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
|  | `reports.export` | ✓ | ✓ | ✓ | ✓ | — | — |
|  | `reports.custom` | ✓ | ✓ | — | — | — | — |
| **Settings** | `settings.view` | ✓ | ✓ | ✓ | — | — | — |
|  | `settings.create` | ✓ | ✓ | — | — | — | — |
|  | `settings.edit` | ✓ | ✓ | — | — | — | — |
|  | `settings.delete` | ✓ | ✓ | — | — | — | — |
|  | `settings.users` | ✓ | ✓ | — | — | — | — |
|  | `settings.roles` | ✓ | ✓ | — | — | — | — |
|  | `settings.audit_log` | ✓ | ✓ | — | — | — | — |
| **AI assistant** | `ai.use` | ✓ | ✓ | ✓ | ✓ | ✓ | — |
|  | `ai.settings` | ✓ | ✓ | — | — | — | — |

<Tip>
Read the row, not the column: the practical question is usually "does this role hold this permission?", not "what does it hold in total". When designing a new role, start from the column closest to your need, copy it, then remove.
</Tip>

---

## The "own documents" permission (`own`)

- `module.own` means the user sees **only their own documents** in the module — not every document of the company.
- A practical example: a sales rep holds `sales.own`, opens the invoice list, and sees only their own invoices; a colleague's invoices do not appear at all and are not hidden by a manual filter.
- In point of sale `pos.own` is called **"My shifts only"**: the rep sees their own shifts, not every other cashier's.
- The restriction also applies to the AI assistant: the rep cannot read or edit anyone else's invoices through "Maghz", because the assistant's tools are filtered by permission.
- The restriction does not apply to `admin` and `super_admin`: the system applies no ownership filter to them at all.
- A rep sees inventory items under `inventory.own` to look up prices and quantities but cannot edit them, because they do not hold `inventory.edit`.

<Warning>
`own` is a **substitute** for `view`, not an addition. A user holding both `sales.own` and `sales.view` sees every company document, because `view` opens them all. When building a custom role, pick one: either `view` or `own`.
</Warning>

---

## Behavioural rules tied to the matrix

| Rule | Practical effect |
|---|---|
| The sidebar adapts | A module in which you hold no view or create permission disappears — the viewer sees no settings, the rep sees no HR |
| Buttons disappear with the permission | "Create invoice" is not shown to someone without `sales.create`; it is not shown disabled. A missing button is a diagnosis, not a fault |
| Posting is an independent action | `sales.edit` does not allow posting; `sales.post` is separate because posting creates an entry that affects the books |
| Deletion is for drafts | Even the holder of `delete` cannot delete a posted document — correct it with a return or a reversing entry |
| System roles are protected | The six roles cannot be edited; they can be **copied** to create a custom role |
| Permission changes require re-login | Session permissions are read at sign-in, so a grant takes effect only after the user signs out and back in |

<Note>
Custom roles are stored in the database and read with the session, but anything granted inside an open session stays as it was until re-login. This explains most "I granted the permission and it did not work" reports.
</Note>

---

## Tips

- **Start from the default roles**, then customize. Never grant `*` to anyone; a broad permission is forgotten and lasts for years.
- **Review the matrix quarterly** and on every staffing change — permissions accumulated on someone who moved to another job are the most common hole.
- **Create a role by copying**, such as "Purchase accountant" from `accountant`, instead of editing the original that serves others.
- **Diagnose in order**: does the role hold the permission? did the user re-login after the grant? does the document belong to the user (the `own` case)? does the document state hide it (cancelled or draft)?
- **Check the effect on reports too**: granting `reports.export` opens export for every report, not one.

---

<CardGroup cols={2}>
  <Card title="Users and roles" icon="users" href="/en/05-users-roles/index">
    Creating a custom role, copying a system role, and assigning permissions to users.
  </Card>
  <Card title="Audit log" icon="clock-rotate-left" href="/en/05-users-roles/index">
    Who changed whose permissions, and when — requires `settings.audit_log` to view.
  </Card>
  <Card title="Glossary" icon="list-check" href="/en/99-appendix/01-glossary">
    What RBAC and "own documents" mean alongside the rest of the system's terms.
  </Card>
  <Card title="Troubleshooting" icon="triangle-exclamation" href="/en/99-appendix/04-troubleshooting">
    When a menu or button disappears and you do not know which permission governs it.
  </Card>
</CardGroup>

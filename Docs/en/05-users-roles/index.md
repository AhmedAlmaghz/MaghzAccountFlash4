---
title: "Users, Roles & Permissions"
sidebarTitle: "Users & Permissions"
description: "Who enters the system, what they see, and what they can do: 59 permissions in 12 groups and 6 roles, with an audit log for every sensitive action."
slug: "en/05-users-roles/index"
group: "Users & Permissions"
language: "en"
created: 2026-09-12
version: "1.16.1"
author: "Ahmed Almaghz"
---

# Users, Roles & Permissions

![Users list](../assets/users-roles/users-list.png)

<Info>
This area answers three connected questions: **who gets in?** (users), **what can they do?** (roles), and
**what did they actually do?** (audit log). One rule governs all of it: never grant a permission to a user
directly — grant it to a role, then add the user to the role. That separation is what makes permission review
possible: you review six roles instead of a hundred individual exceptions.
</Info>

- **Access:** Sidebar ← Settings ← Users / Roles / Audit Log
- **Routes:** `/users`, `/roles`, `/audit-logs`
- **Permissions:** `settings.users`, `settings.roles`, `settings.audit_log`

---

## The permission model

```mermaid
flowchart LR
    U["User"] -->|holds| R["Role"]
    R -->|holds| P["59 permissions in 12 groups"]
    P --> M["Operational modules"]
    P --> S["Reports, settings, AI"]
    R -->|isSystem| L["Locked — clone only"]
    U --> A["Audit log"]
    R --> A
```

<Note>
The permission is checked on every sensitive operation **at the logic level**, not only in the interface.
Hiding a button is not protection; hiding a menu is not protection. Real protection is that the request itself
is refused when it lacks the permission.
</Note>

---

## The six roles

| Role | Scope |
|---|---|
| `super_admin` (system super admin) | Every permission always, without exception — granted automatically |
| `admin` (administrator) | Everything **except** `core.edit` |
| `manager` (general manager) | View, create, edit, and post in most modules; view settings; export reports |
| `accountant` | Full accounting, sales and purchases without delete, reports with export |
| `sales_rep` (sales representative) | `sales.own` with `sales.create` and `sales.edit`, likewise `pos.own` and `crm.own` |
| `viewer` | View only in operational modules — no create, no edit, no export |

<Warning>
`sales_rep` does not hold `sales.view` but `sales.own`. The result: the module is not hidden from them, but
lists are filtered automatically to their own documents. That is the difference between "blocked from the
module" and "restricted to their documents" — and it is not a permission bug.
</Warning>

---

## Permission format

Every permission is written `module.action` and shown in a grid grouped by module.

### Actions in operational modules

| Permission | Meaning |
|---|---|
| `module.view` | Full view — every company document in the module |
| `module.own` | My documents only — lists are filtered to the user themselves |
| `module.create` | Create new documents |
| `module.edit` | Edit documents |
| `module.delete` | Delete documents (in practice, drafts) |
| `module.post` | Posting — available in accounting, inventory, sales, POS, purchases, manufacturing, and HR; it creates the entry and locks editing |

### The twelve groups

| Group | Count | Permissions |
|---|---:|---|
| System (`core`) | 2 | `core.view`, `core.edit` |
| Accounting (`accounting`) | 6 | view, own, create, edit, delete, post |
| Inventory (`inventory`) | 6 | view, own, create, edit, delete, post |
| Sales (`sales`) | 6 | view, own, create, edit, delete, post |
| POS (`pos`) | 4 | view, own, create, post |
| Purchases (`purchases`) | 6 | view, own, create, edit, delete, post |
| Manufacturing (`manufacturing`) | 6 | view, own, create, edit, delete, post |
| HR (`hr`) | 6 | view, own, create, edit, delete, post |
| CRM (`crm`) | 5 | view, own, create, edit, delete |
| Reports (`reports`) | 3 | view, export, custom |
| Settings (`settings`) | 7 | view, create, edit, delete, users, roles, audit_log |
| AI assistant (`ai`) | 2 | use, settings |

**Total: 59 permissions in 12 groups.** The `*` wildcard grants every permission — use it very sparingly and
review it harder.

<Note>
**POS has no `edit`/`delete`:** those actions do not exist in the module at all — an invoice is created and
posted, and a correction is a return rather than an edit. They were removed from the catalogue in `v0.51.1`
after being displayed with nothing behind them.
</Note>

---

## The users screen (`/users`)

![Add or edit user dialog](../assets/users-roles/user-modal.png)

- **Purpose:** manage login accounts and link them to roles and branches
- **Filters:** search by name, and a filter list by role
- **The table:** name (with an avatar from the first letter), email, role (as a badge), branch, status

### Form fields

| Field | Description | Required |
|---|---|---|
| Username | The login identifier; appears in the audit log | Yes |
| Email | For contact and recovery | No |
| Full name | The display name | No |
| Phone number | For contact | No |
| Role | Determines the permissions | Yes (default: accountant) |
| Branch | A specific branch, or "All branches" | No |
| Active account | Clearing it blocks sign-in while keeping the history | Enabled by default |

### Actions

| Action | How it works |
|---|---|
| View details | A dialog with email, phone, branch, creation date, and last login |
| Reset password | Key icon → new password → confirm |
| Deactivate / activate | Toggle with confirmation; deactivation blocks sign-in without deleting history |
| Delete | Delete icon with a red confirmation |

### Password policy

One correct policy everywhere — on the server, in the UI, and in the first-run wizard, with no exceptions:

| Rule | Detail |
|---|---|
| **Length** | At least 12 characters |
| **Mix** | At least one letter and at least one digit — Latin or Arabic alike |
| **Arabic-Indic digits** | `١٢٣٤٥٦٧٨٩` count as real digits, not symbols |
| **Validation** | A live checklist under the field shows each rule being satisfied as you type |

<Note>
The old messages saying "6 characters" or "8 characters" are gone: every layer enforces 12 now, so a
password accepted on one screen can no longer be rejected on another.
</Note>

<Warning>
**You cannot delete yourself, deactivate yourself, or reset your own password here.** The delete, deactivate,
and reset-password buttons are disabled on your own account row. This prevents locking the system out by
accident — the incident where a company most often loses access to its own system.
</Warning>

---

## The roles screen (`/roles`)

![Roles and permissions list](../assets/users-roles/roles-list.png)

- **Purpose:** define who does what, with reusable permission groups
- **Display:** cards; the name, description, the first 6 badges then `+N`, and a **"System"** badge for built-in roles
- **Search:** by name

### Actions on a role

| Action | Detail |
|---|---|
| New role / edit | A dialog with the name (required), description, and permission grid |
| Clone | Creates a role named "[name] - Copy" with the same permissions — the fastest route to a custom role |
| Delete | With confirmation — **not available for system roles** |

### The permission grid

Grouped by the twelve modules:

- Click a **module name** = "select all" for its permissions, and click again to clear them.
- Or toggle each permission on its own.
- The module checkbox shows: checked (all), partly filled (some), or empty.
- A counter above the grid shows how many permissions are selected.

<Note>
System roles (`isSystem`) are locked: the name and description are disabled, the grid is dimmed, and the save
button reads "Read-only" with a warning at the top of the dialog. The solution is not to break the lock but to
**clone**: copy the role, edit the copy, save it as a custom role, then assign users to it.
</Note>

---

## Route protection

Hiding a menu item is a visual convenience. Protection works on two levels:

1. **The sidebar** hides modules you hold no permission in (`view`, `own`, or `create`).
2. **Every route is protected at the URL level**: typing `/accounting` directly without `accounting.view` does not open the page — you are redirected to the dashboard. The same applies to `/users`, `/roles`, and `/audit-logs`.

The session also ends automatically after **30 minutes** of inactivity, refreshed with every click, keystroke,
or scroll.

---

## The audit log (`/audit-logs`)

![Audit log screen](../assets/users-roles/audit-log.png)

- **Purpose:** a read-only record of every sensitive action — nothing in it is edited or deleted
- **What it records:** create, edit, delete, post, cancel, login, logout, password reset, activate/deactivate
- **Filters (5):** user, table, action, from date, to date — with "Reset filters"

| Table | Examples recorded |
|---|---|
| Users and roles | User created, role permissions changed, account deactivated |
| Accounts and entries | Journal entry, posting, cancellation |
| Invoices | Sales, purchases, posting, draft deletion |
| Master data | Products, customers, suppliers, employees, warehouses |

- **Details:** the user (with an avatar), the action as a coloured badge, the table, the record ID, and the time. Edit records keep the **old and new values**, and the **IP address** is recorded.
- **Export:** Excel and PDF — the current list after filters, with translated labels, and the PDF laid out RTL with the company name.

<Note>
The audit log is an **after-the-fact** tool, not a prevention tool. It does not stop a deletion; it makes the
deletion visible and attributed to a name. Its whole value is that it cannot be edited — even the super admin
cannot erase a line from it.
</Note>

---

## Recommended workflow — hiring a sales rep

Example: Sami, a sales representative for the Aden branch.

<Steps>
  <Step title="Review the roles first">
    Settings ← Roles. The `sales_rep` role is ready and may be enough. To customise: clone it and add `crm.create`, for example.
  </Step>
  <Step title="Create the user">
    Settings ← Users ← "New user".
  </Step>
  <Step title="Enter the details">
    Login name `sami`, the full name, the phone, and the email.
  </Step>
  <Step title="Assign the role and branch">
    Role "Sales representative", branch "Aden".
  </Step>
  <Step title="Keep the account active and save">
    Hand over the initial password; at the first doubt use "Reset password".
  </Step>
  <Step title="Watch the activity">
    From the audit log, filtered on their name: sign-ins, invoices, any edit.
  </Step>
</Steps>

---

## Key rules

- The permission is checked on every sensitive operation, not only in the interface.
- `module.own` filters lists to the user but does **not** prevent creating new documents.
- Changing a role's permissions applies **immediately** to everyone holding it, and sessions are refreshed.
- Every operation on the users and roles screens is recorded in the audit log.
- A deactivated user is blocked from signing in immediately, and their old session is refused.
- Deletion is for drafts only: a posted document is corrected with a return or a reversing entry, not by deleting it.

---

## Common errors

| Symptom | Cause | Fix |
|---|---|---|
| I do not see the "New user" button | No `settings.edit` or `settings.users` | Ask for it to be granted to your role |
| The delete/deactivate buttons are greyed out on a user | That is your own account | Use another account to manage it |
| "Read-only" in the role dialog | The role is a system role (`isSystem`) | Click "Clone" and create a custom role |
| I typed a route and was returned to the dashboard | The module permission is missing — protection working | Request `module.view` or `module.own` |
| The rep cannot see colleagues' invoices | Intended `sales.own` behaviour | Grant `sales.view` if you want full visibility |
| "You do not have permission to view the audit log" | No `settings.audit_log` | Granted to management — ask the system admin |

<AccordionGroup>
  <Accordion title="Why can I not grant a permission to a user directly?" icon="lock">
    Because individual permissions lose their reviewability. With roles, the question "who can post?" has one
    answer: whoever holds a role containing `post`. With individual exceptions, the answer is a long file no one reads.
  </Accordion>

  <Accordion title="Is deactivating a user enough instead of deleting them?" icon="users">
    Yes, and it is the recommended move when an employee leaves. Deactivation blocks sign-in immediately and
    keeps the documents linked to their name, so your records do not lose their reference.
  </Accordion>

  <Accordion title="Why do some modules appear in the menu and others do not?" icon="sitemap">
    The menu is built from your permissions: anyone with no view or create permission in a module does not see
    it. A module disappearing means a missing permission, not a broken menu.
  </Accordion>

  <Accordion title="Do role changes affect open sessions?" icon="arrows-rotate">
    Yes, sessions are refreshed after the change, so the user sees the effect on their next action. You do not
    need to force a sign-out, but the change may interrupt an operation in progress.
  </Accordion>
</AccordionGroup>

---

## Tips

- **Start with the built-in roles**; create a custom one only on real need — fewer roles are easier to review.
- **Always use "Clone"** instead of building a role from scratch.
- **Review the audit log weekly**, and filter for "delete" and "password reset" first.
- **Deactivate on departure, do not delete**: the history linked to the user is an asset you cannot recover.
- **Review roles quarterly**: a permission left behind after someone's duties change is a silent risk.

---

<CardGroup cols={2}>
  <Card title="Permissions matrix" icon="shield" href="/en/99-appendix/02-permissions-matrix">
    The full table: every permission against every role on a single page.
  </Card>
  <Card title="Company settings" icon="building" href="/en/04-settings/01-company">
    The entity details and tax numbers that appear on documents.
  </Card>
  <Card title="AI assistant" icon="robot" href="/en/15-ai-assistant/index">
    How the assistant's tools are filtered by the same RBAC permissions.
  </Card>
  <Card title="Default accounts" icon="gear" href="/en/04-settings/06-default-accounts">
    The `settings.edit` permission needed to change the posting map.
  </Card>
</CardGroup>

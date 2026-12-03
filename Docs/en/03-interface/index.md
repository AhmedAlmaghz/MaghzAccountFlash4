---
title: "The General Interface"
sidebarTitle: "The General Interface"
description: "Screen structure, the sidebar, the header, global search, the user menu, and themes."
slug: "en/03-interface/index"
group: "Interface & Navigation"
language: "en"
created: 2026-09-13
version: "0.36.17"
author: "Ahmed Almaghz"
---

# The General Interface

<Info>
**Read this page once and save yourself hours.** Everything you need to navigate the system starts from four fixed
elements: the sidebar, the header, the content area, and the tab bar on mobile.
</Info>

## Screen structure

![Sidebar with the module list](../assets/interface/sidebar.png)

The interface is built on a grid of four areas, each with one clear job:

| Part | Location | Purpose |
|---|---|---|
| **Sidebar** | Right of the screen (in Arabic mode) | Navigation between the **14** modules |
| **Header** | Top of the screen | Active company, global search, home, assistant, user menu |
| **Content area** | Center | The current page |
| **Bottom tab bar** | Bottom of the screen (mobile only) | Quick access to the first 4 modules plus "More" |

---

## The sidebar

The sidebar is the **map of the system**. Modules are grouped by business cycle, not alphabetically:

```mermaid
mindmap
  root((MaghzAccount))
    Home
      Dashboard
      Maghz AI assistant
    Operations
      Sales
      Point of sale
      Purchases
      Inventory
      Manufacturing
    Management
      Accounting
      HR
      CRM
    Analysis
      Reports hub
    System
      Settings
```

<Note>
**Every section has a landing page.** Press the section name to open it directly, or press the collapse arrow
next to it to expand its sub-pages without leaving your current page.
</Note>

### Collapsing and scrolling

| Action | How | Result |
|---|---|---|
| **Collapse / expand the sidebar** | Arrow button at the bottom of the sidebar | Toggles between full width and compact mode (icons only) — **your choice is saved** |
| **Scroll between sections** | Mouse wheel inside the sidebar | All sections scroll vertically |
| **Mobile / small screen** | Menu button in the header | The sidebar appears as a sliding drawer with a dimmed overlay |
| **Close the drawer** | Click outside or press `Escape` | Returns you to the content |

### Hiding by permission — and why it is not protection

Modules your role cannot access are **hidden from the sidebar** automatically. For example, a sales representative (`sales_rep`) does not see Settings or Accounting, while an administrator (`admin`) sees everything.

<Warning>
**Hiding a menu is an organizational convenience for a cleaner experience — not the actual protection.**

The real protection is that **every route in the system is protected independently**. Even if a user types the address
of a page they are not allowed to open, the page is refused and its data is not shown.

The golden rule: **the permission is checked on every route, and hiding is only a visual reflection of it.**
</Warning>

---

## The header

![Top header bar](../assets/interface/header.png)

A bar that stays fixed on every page — it does not move when you scroll:

| Element | Location | Function |
|---|---|---|
| **Active company** | Top right (logo + name) | The business whose data you are working on — everything you create is recorded against it |
| **Global search** | Top center (or a magnifier icon) | Instant search across pages, customers, suppliers, products, and invoices |
| **Home button** | House icon | Immediate return to the dashboard |
| **AI assistant** | Robot icon | Shown only to users with the `ai.use` permission |
| **User menu** | Top left | All account and appearance options |

### Global search — `Ctrl+K`

<CardGroup cols={2}>
  <Card title="Open it instantly" icon="keyboard">
    Press `Ctrl+K` on any screen, or `Cmd+K` on macOS, or click the magnifier icon.
  </Card>
  <Card title="Type and find" icon="magnifying-glass">
    It searches page names, customers, suppliers, products, and invoice numbers at the same time.
  </Card>
</CardGroup>

Results are grouped by type, and each result opens its correct page directly — no manual navigation needed.

<Tip>
**One habit saves enormous time:** stop walking through menus to reach a page whose name you know. Press
`Ctrl+K` and type the first three letters. Most experienced users never open the sidebar at all.
</Tip>

---

## The user menu

![User menu: language, appearance, and profile](../assets/interface/user-menu.png)

Click your avatar in the header to open the menu:

| Option | Function |
|---|---|
| **Identity card** | Your avatar, name, email, and role badge (such as `admin`) |
| **Language** | Instant switch between **Arabic** and **English** — the interface and its direction change immediately |
| **Appearance** | Toggle between **light mode** and dark mode |
| **All themes** | A quick link to the appearance and themes page |
| **Profile** | Edit your full name, phone, and avatar |
| **Change password** | Requires entering the current password |
| **Settings** | A link to the main settings page |
| **Sign out** | Ends the session and returns to the sign-in screen |

---

## Appearance and themes

![Themes and appearance page](../assets/settings/themes.png)

- **Access:** Settings ← Appearance and themes, or User menu ← All themes

Here you control the visual identity of the whole system:

| Feature | Detail |
|---|---|
| **Identity themes** | Ready themes in light and dark (emerald and gold) — activate one with a single click |
| **My own themes** | Create a custom theme in your company colors, then edit or delete it |
| **Live preview** | Before saving, you see a real rendering of the sidebar, header, and buttons in the chosen colors |

### Creating a custom theme

<Steps>
  <Step title="New theme">Press the **"New theme"** button at the top of the page.</Step>
  <Step title="Name in both languages">
    Enter the theme name **in Arabic and English** — both are required.
  </Step>
  <Step title="Choose the mode">Light or dark. The theme inherits its remaining colors from the mode.</Step>
  <Step title="Set the colors">Every field accepts hex only (`#RRGGBB`) — see the table below.</Step>
  <Step title="Choose the font">Cairo, Inter, Plex, or the system font.</Step>
  <Step title="Preview, then save">The theme activates immediately, and you can return to an identity theme at any time.</Step>
</Steps>

| Color | What it controls |
|---|---|
| **Primary color** (emerald) | Main buttons, active links, and highlight elements |
| **Accent color** (gold) | Badges and secondary touches |
| **Background** | The window background |
| **Surface (cards)** | The background of cards and tables |
| **Sidebar background** | The sidebar background |
| **Header background** | The top bar background |
| **Link color (default)** | The text of inactive menu items |
| **Link color (active)** | The text and icon of the section you are in |
| **Icon color (default)** | Icons of inactive menu items |

<Note>
Deleting an active theme returns you **automatically** to the default identity theme — you will never be left
with an uncolored interface.
</Note>

---

## Text direction (RTL)

The system is **Arabic-first**, not merely translated:

- The default interface is **right-to-left (RTL)**: the sidebar on the right, the header mirrored, and forms read naturally in Arabic.
- Switching to English from the user menu flips the direction entirely to **LTR** — tables, fields, and icons swap positions automatically.
- Technical fields (password, codes, document numbers such as `INV-0001`) are always displayed **in Latin direction** inside the Arabic interface so they read correctly.

<Warning>
**Never type document numbers by hand into plain text fields.** Document numbers come from
[Document sequences](/en/04-settings/04-document-sequences) automatically, and any manual edit breaks the sequence.
</Warning>

---

## Quick route map

The full path for the most-used pages — follow the same pattern for every module:

| Page | Full path |
|---|---|
| Dashboard | Sidebar ← Dashboard |
| New sales invoice | Sales ← Sales invoices ← "New invoice" |
| Cashier screen | Point of sale ← Cashier screen |
| New journal entry | Accounting ← Journal entries ← "New entry" |
| Customer statement | Reports ← Customer statement |
| Add a user | Settings ← Users |
| Backup | Settings ← Backup |
| Restart the wizard | Settings ← Reset |

---

## Smart tables on every screen

Every table in the system is built on one shared component (`DynamicTable`), so what you learn on one screen works everywhere:

<CardGroup cols={2}>
  <Card title="Hide and show columns" icon="columns">
    Choose the columns that matter to you, and the system remembers your choice per table.
  </Card>
  <Card title="Filter per column" icon="filter">
    An independent text, number, or date filter under each header — stack several filters together.
  </Card>
  <Card title="Instant sorting" icon="arrow-down-wide-short">
    Click a header to sort ascending or descending.
  </Card>
  <Card title="Saved settings" icon="floppy-disk">
    Your preferences are saved in the browser — they are there when you return next time.
  </Card>
</CardGroup>

---

## Tips

- **Keep `Ctrl+K` in muscle memory** — global search is the fastest route to any page or record without walking the menus.
- **Set a theme in your company colors** and share the sense of identity with your team — the light/dark toggle works with any theme.
- **The company name in the header is a constant reminder:** if you run more than one business, always confirm the active company before any invoice.
- **On mobile**, use the bottom tab bar and then "More" — the same permissions apply there without exception.
- **Buttons are hidden, not disabled:** what you lack permission for you never see, so do not hunt for a greyed-out button.

---

<CardGroup cols={2}>
  <Card title="Settings" icon="gear" href="/en/04-settings/index">
    Company, currencies, tax, and numbering — the foundation before any activity.
  </Card>
  <Card title="Users and roles" icon="users" href="/en/05-users-roles/index">
    Who sees what, and how to configure it precisely.
  </Card>
</CardGroup>

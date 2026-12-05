---
title: "Keyboard Shortcuts — the Keyboard Is Enough"
sidebarTitle: "Keyboard Shortcuts"
description: "Every shortcut in MaghzAccount v0.36.21: the command palette, the AI assistant chat, and completing a POS sale — with the conflict and protection rules."
slug: "en/99-appendix/03-shortcuts"
group: "Appendices"
language: "en"
created: 2026-09-12
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Keyboard Shortcuts — the Keyboard Is Enough

<Info>
The shortcuts serve one goal: never lift your hand off the keyboard during repetitive work. Three of them carry most of the value — `Ctrl + K` for navigation, `F2`/`F9` at the till, and `Ctrl + Shift + K` to ask "Maghz". Learn those first, then add the rest. Till shortcuts work inside the point-of-sale screen only; search and chat work from any page.
</Info>

## Quick summary

| Shortcut | Context | Function |
|---|---|---|
| `Ctrl + K` or `Cmd + K` | All pages | Open or close the command palette and global search |
| `Ctrl + Shift + K` or `Cmd + Shift + K` | All pages | Open or close the "Maghz" AI assistant chat |
| `F2` | Point of sale | Focus the search or barcode field and select its text |
| `F9` | Point of sale | Open the payment screen |
| `F10` | Point of sale | Hold the current cart |
| `Enter` | Till search field | Add the matching item to the cart |
| `↑` / `↓` | Command palette | Move between results |
| `Enter` | Command palette | Open the selected page |
| `Escape` | Dialogs, menus, panels | Close the open element |

```mermaid
flowchart LR
    K["Ctrl + K"] --> P["Command palette"]
    SK["Ctrl + Shift + K"] --> C["Maghz chat"]
    ESC["Escape"] --> X["Close the open layer"]
    P --> NAV["Navigate every permitted page"]
    C --> ASK["Ask a question or run an action"]
    POS["F2 / F9 / F10"] --> CASH["Till only"]
```

## The command palette — the fastest route to any screen

`Ctrl + K` from any page opens a panel listing every page of the system grouped by navigation group, and also shows instant search results for customers, suppliers, and items.

<Steps>
  <Step title="Open the palette">
    Press `Ctrl + K` — a search field appears with the cursor already in it. Pressing it again closes the palette.
  </Step>
  <Step title="Type what you need">
    Type "invoice", "tax", or a customer name — matching pages and entities appear ranked.
  </Step>
  <Step title="Move with the keyboard">
    `↑` and `↓` move between results, and `Enter` opens the selected one.
  </Step>
  <Step title="Close without opening">
    `Escape` closes the palette and returns you to your page as it was.
  </Step>
</Steps>

<Note>
The palette lists only pages your role may see. If you search for a module and it does not appear, the cause is a permission, not search — check the permissions matrix.
</Note>

<Tip>
The command palette searches **everything**: pages, groups, customers, suppliers, and items. Do not open the inventory list to hunt for an item — press `Ctrl + K` and type the name.
</Tip>

## Point of sale — one-handed till work

The till screen is the richest in shortcuts because it is built for a fast, repetitive rhythm in front of a queue.

| Shortcut | Function | Detail |
|---|---|---|
| `F2` | Focus search | Jumps to the barcode field **and selects the previous text**, so you type straight over it |
| `F9` | Pay | Opens the payment screen (cash, credit, mixed) — does nothing on an empty cart |
| `F10` | Hold cart | Parks the current cart under an automatic time-based name, such as "Cart 14:32" |
| `Enter` | Add item | In the search field: adds the match to the cart and clears the field for the next barcode |

A full till run with no mouse:

```mermaid
flowchart LR
    A["F2 — focus search"] --> B["Scan the barcode"]
    B --> C["Enter — add to cart"]
    C --> D{"Another customer waiting?"}
    D -->|"Yes"| E["F10 — hold the cart"]
    D -->|"No"| F["F9 — pay"]
    E --> G["Restore the cart later"]
    F --> H["Collect and print the receipt"]
```

<Warning>
`F10` holds the cart **without deleting it**: held carts are stored on the device and restored from the held-carts list in the till screen. Do not re-enter the items from scratch thinking the cart was lost.
</Warning>

<AccordionGroup>
  <Accordion title="Why does F9 not work before scanning an item?" icon="cash-register">
    Because `F9` opens the payment screen, and paying for an empty cart is meaningless — the system blocks the move deliberately. Scan at least one item, then press `F9`.
  </Accordion>
  <Accordion title="Can I hold more than one cart?" icon="box">
    Yes. Each `F10` press holds the current cart under its own time-based name, and any cart is restored from the list by that name. There is no practical limit within one shift.
  </Accordion>
</AccordionGroup>

## The "Maghz" chat

| Key | Function |
|---|---|
| `Ctrl + Shift + K` | Open or close the floating chat over the current page |
| `Enter` | Send the message from the chat field |
| `Escape` | Close the chat — **except** when the cursor is inside the input field, so you do not lose your draft |

<Note>
`Ctrl + K` is the command palette, `Ctrl + Shift + K` is the chat — the split is deliberate. Using one key for both would open them together and stack two layers over the screen.
</Note>

## Closing with Escape

`Escape` follows a **one layer per press** rule, from the top down:

| What is open | What `Escape` does |
|---|---|
| A modal dialog | Closes it and returns you to the background |
| An actions menu (print, export) | Closes it without running anything |
| The command palette | Closes the palette |
| The "Maghz" chat | Closes it if the cursor is not in the input field |
| A SmartSelect dropdown | Closes it and returns focus to the field |

## Conflicts and protection

- Till shortcuts (`F2`, `F9`, `F10`) work **inside the point-of-sale screen only** — they have no effect elsewhere.
- `Ctrl + K` and `Ctrl + Shift + K` are fully independent: pressing one does not open the other.
- Inside multi-line text fields the system protects typing first: `Enter` sends, and `Escape` does not erase what you wrote.
- `Escape` never closes more than one layer, so you do not lose a form open underneath.

```mermaid
flowchart TB
    E["Escape press"] --> C1{"Which layer is on top?"}
    C1 -->|"Dialog"| A1["Close the dialog"]
    C1 -->|"Actions menu"| A2["Close without running anything"]
    C1 -->|"Command palette"| A3["Close the palette"]
    C1 -->|"Chat, cursor outside the field"| A4["Close the chat"]
    C1 -->|"Chat, cursor inside the field"| A5["Nothing — draft protected"]
```

<Tip>
On keyboards that make `F9`/`F10` media keys (brightness or volume), enable `Fn Lock` or use the on-screen equivalents. The shortcuts themselves work in Arabic and English because they are function keys, not letters.
</Tip>

<AccordionGroup>
  <Accordion title="I pressed Ctrl + K and the chat did not open — is something broken?" icon="keyboard">
    No. `Ctrl + K` opens the command palette, and the chat needs `Ctrl + Shift + K`. The split exists to stop layers stacking.
  </Accordion>
  <Accordion title="I lost focus at the till after a dialog" icon="magnifying-glass">
    Press `Escape` to close the remaining dialog, then `F2` to return to the search field. No mouse needed.
  </Accordion>
  <Accordion title="I held a cart with F10 and cannot find it" icon="box">
    Open the held-carts list in the till screen and restore it by its time-based name. The cart is not deleted automatically.
  </Accordion>
  <Accordion title="Do I need a special shortcut for the barcode?" icon="tag">
    No. The scanner types its digits into the search field and sends `Enter` automatically, so the item is added exactly as if you typed it.
  </Accordion>
  <Accordion title="Why do F9/F10 not work on my laptop?" icon="triangle-exclamation">
    Usually because the `F` keys are set to media functions. Enable `Fn Lock` or press `Fn` with the key, or use the on-screen pay and hold buttons.
  </Accordion>
</AccordionGroup>

## Decision table

| Your need | Shortcut |
|---|---|
| Jump to any page quickly | `Ctrl + K`, type the name, `Enter` |
| Find a customer or item | `Ctrl + K`, then the entity name |
| Ask "Maghz" about a figure or screen | `Ctrl + Shift + K`, then `Enter` |
| Start a quick sale | `F2`, scan, `Enter` |
| Complete a payment | `F9` with a non-empty cart |
| Defer a customer | `F10` |
| Leave any layer | `Escape` — once per layer |

## Tips

- **Train the cashier on one path** before the first shift: `F2`, scan, `Enter`, `F9`, confirm. Repetition builds the habit faster than memorizing a table.
- **Make `Ctrl + K` your first habit**: faster than navigating menus, and it introduces you to screens you did not know existed.
- **Print the quick summary** and pin it by the till; three lines are enough.
- **Do not invent shortcuts**: if it is not on this page, it does not exist. Search the command palette instead of trying random combinations.

---

<CardGroup cols={2}>
  <Card title="Point of sale" icon="cash-register" href="/en/10-pos/01-terminal">
    A full walkthrough of the till screen where the F2/F9/F10 shortcuts work.
  </Card>
  <Card title="Maghz AI assistant" icon="robot" href="/en/15-ai-assistant/index">
    How to use the floating chat and the confirmation cards.
  </Card>
  <Card title="The interface" icon="columns" href="/en/03-interface/index">
    The sidebar and header, and where global search lives.
  </Card>
  <Card title="Troubleshooting" icon="triangle-exclamation" href="/en/99-appendix/04-troubleshooting">
    When a shortcut stops working or a button you used disappears.
  </Card>
</CardGroup>

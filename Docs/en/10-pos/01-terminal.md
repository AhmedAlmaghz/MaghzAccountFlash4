---
title: "Cashier Screen — Atomic Selling from the First Barcode to the Receipt"
sidebarTitle: "Cashier Screen"
description: "The main POS screen: locked until a shift opens, a touch grid and barcode scanning, held carts, and an atomic payment that produces an invoice, an entry, a stock movement, and a thermal receipt."
slug: "en/10-pos/01-terminal"
group: "Point of Sale (POS)"
language: "en"
created: 2026-09-12
version: "1.16.1"
author: "Ahmed Almaghz"
---

# Cashier Screen — Atomic Selling from the First Barcode to the Receipt

![The cashier screen: barcode, touch grid, and cart](../assets/pos/terminal.png)

<Info>
This is the screen where the cashier spends the day. It runs full screen outside the app shell, locks
itself until a shift is open, and at payment executes **one transaction** that creates the invoice, the
lines, the payments, the entry, and the stock movements together. If any part fails, all of it rolls
back — which is why you never see a sale without an entry or an entry without goods.
</Info>

- **Access:** Sidebar ← Point of Sale, or directly `http://…/pos`
- **Minimum permission:** `pos.view` to enter, `pos.create` / `pos.post` to sell
- **Layout:** no sidebar and no header — a design decision that prevents leaving the sale by accident

---

## Locked until a shift opens

As soon as the screen opens, it checks for an open shift belonging to the current user:

| State | What you see |
|---|---|
| No open shift | An opening prompt only: pick the **cash box**, enter the **opening float**, then click "Open shift" |
| Open shift | A **shift badge** at the top of the screen: cash box name + time elapsed since opening, updating live |

<Warning>
The prompt is not a suggestion. The screen accepts no sale before opening, and the one-shift-per-user rule
is enforced at the database level, so opening two windows or two devices does not bypass it.
</Warning>

---

## The top bar

| Element | Function |
|---|---|
| Search / barcode | The main search field; **F2** focuses it and selects its text so you can type over it |
| Hardware scanner | Supports keyboard-wedge scanners that type the code and send Enter — searches exactly by barcode, SKU, or code |
| Customer selector | Shows the **default walk-in customer**; change it before any credit sale |
| Held carts | Shows suspended carts to resume or discard |
| Reprint last receipt | Reprints the receipt of the last sale in the current shift |
| Close shift | Opens the count, close, and Z report dialog |
| Exit | Returns to the app shell |

<Note>
The scanner searches **exactly first**: the first exact match on barcode, SKU, or code goes straight into
the cart with no selection dialog. If the scanner adds the wrong product, the cause is usually a code
duplicated between two products — check barcode uniqueness on the product records.
</Note>

---

## The touch grid

- **Large tiles** carrying the product name, code, price, and a **live stock badge** holding the total available quantity across all warehouses.
- **A zero tile is greyed out and not tappable**, unless `pos.allowNegativeStock` is enabled.
- Search inside the grid is **debounced**: no query on every keystroke, only after you pause — which keeps typing smooth on large databases.
- The grid shows active products that have a selling price, capped at 200 results.

---

## The cart panel

| Action | How |
|---|---|
| Increase or decrease quantity | The **+ / −** buttons on the line; reaching zero removes the line |
| Delete a line | The ✕ button on the line |
| Empty the cart | The trash button at the top of the panel |
| One product in two units | **Two separate lines** keyed by product + unit — "carton" and "piece" are never merged |

### How totals are computed

The order follows sales invoice logic literally, and every step is rounded to the decimal places set in
company settings — so it matches exactly what will post to the books:

```mermaid
flowchart LR
    A["Unit price"] --> B["Line discount %"]
    B --> C["Line total"]
    C --> D["Subtotal"]
    D --> E["Invoice-level VAT"]
    E --> F["Grand total"]
```

**Loss protection:** the cart, the current customer, and the held carts are saved in `localStorage` under
the key `maghzaccount-pos`. Refresh the page or restart the device and the in-progress sale is not lost.
Switching company empties the cart automatically — another company's data has no meaning in this drawer.

---

## Held carts

Serve several customers in rotation without losing a cart:

<Steps>
  <Step title="Hold the cart">
    Press **F10** or the hold button when a cart is ready and another customer is waiting.
  </Step>
  <Step title="The cart is stored">
    It is saved with its name, time, and customer, and the current panel is cleared for the next customer.
  </Step>
  <Step title="Serve the next customer">
    Sell normally — the held cart does not affect the current one.
  </Step>
  <Step title="Resume or discard">
    From the held carts list: **Resume** returns it to the panel and replaces whatever is there, or **Discard** deletes it permanently.
  </Step>
</Steps>

---

## The payment dialog — three modes

```mermaid
sequenceDiagram
    participant K as Cashier
    participant S as Screen
    participant DB as Database
    K->>S: F9 to open payment
    alt Cash
        K->>S: Cash received
        S-->>K: Change due instantly, in green
    else Credit
        K->>S: Pick a registered customer
        S-->>K: Full amount onto the customer balance
    else Mixed
        K->>S: Cash amount only
        S-->>K: Credit = total − cash
    end
    K->>S: Confirm payment
    S->>DB: One atomic transaction
    DB-->>S: Invoice + entry + stock + receipt
    S-->>K: 80mm print window
```

### 1. Cash

**Quick cash** buttons: the exact total, then 500 / 1000 / 5000 / 10000. Any amount above the total shows
the change due instantly. A pure cash sale works with no customer selected and is recorded on the default
walk-in customer.

### 2. Credit

Requires a **registered customer**; you cannot sell on credit to the default walk-in customer. The full
amount is added to the customer's balance and appears in their statement and receivables aging.

### 3. Mixed

You type the cash received, and the **credit is computed automatically from the remainder** (total −
cash). It requires a registered customer for the credit part.

<Warning>
In mixed mode, if you enter less cash than the total, the difference is treated as credit. Verify that a
customer is registered before confirming — otherwise payment is rejected with "A registered customer is
required for credit sales".
</Warning>

---

## Payment — what actually happens

On "Confirm payment", nine steps run inside one transaction, all or nothing:

| Step | What happens |
|---|---|
| 1. Shift check | The shift is read with a `FOR UPDATE` lock; if it was closed between opening and payment, the operation is rejected |
| 2. Invoice | An invoice is created in `sales_invoices` flagged `is_pos = true` with the `shift_id` and the cash box |
| 3. Lines | The lines are inserted with the unit, its conversion factor, and the base quantity |
| 4. Payments | One payment row per method used is recorded in `pos_payments` |
| 5. Entry | Debit the cash box for the cash part + debit receivables for the credit part / credit sales + output VAT |
| 6. Stock | Outbound movements deduct from the warehouse with the highest balance per product |
| 7. Status | **Paid** if the full amount was settled in cash, or **Posted** with the credit part added to the customer's balance |
| 8. Recomputation | Totals are recomputed from the lines on the server; an interface edit is rejected on a mismatch |
| 9. Numbering | A new receipt number from the `POS-` sequence, independent of `INV-` |

<Note>
Step 5 may need one more key: an invoice carrying a discount needs `default_discount_allowed` bound,
otherwise payment is rejected with "Allowed discount account is not configured".
</Note>

---

## The thermal receipt

- **`POS-` numbering** with six zero-padded digits (`POS-000123`), fully independent of `INV-`.
- An **80mm RTL template** through the unified print pipeline, suitable for thermal printers.
- **Receipt content, in order:** company header with tax number, address, and phone ← receipt number, date, cashier, and customer ← lines with quantity × unit price ← subtotal before tax, discount, tax, and total ← cash/credit payment split and change ← custom footer from `pos.receiptFooter`.
- **Auto-print** after payment is set by `pos.autoPrint`, with the last receipt reprintable at any time.

<Warning>
Printing needs no pop-ups: on desktop the app creates a PDF, in the Android app the native print dialog opens
(real printer or Save as PDF), and in a browser a standalone receipt document is printed. If printing does not
open on Android, update the app to a build that includes the native print bridge, then use "Reprint last receipt".
</Warning>

---

## Numeric example

A mixed sale: 2 × juice (250 YER) + 1 × biscuits (400 YER) with 5% tax:

| Item | Calculation | Value |
|---|---|---|
| Subtotal | 2×250 + 400 | 900 YER |
| Tax 5% | 900 × 0.05 | 45 YER |
| Total | 900 + 45 | 945 YER |
| Cash received | | 1,000 YER |
| Change due | 1,000 − 945 | 55 YER |

The posted entry: debit cash box 945 / credit sales 900 / credit output VAT 45. Note that the change does
not enter the entry — it is cash returned to the customer, not revenue.

---

## Shortcuts

| Key | Action |
|---|---|
| **F2** | Focus the search field and select its text |
| **F9** | Open the payment dialog |
| **F10** | Hold the current cart |

---

## Common errors and fixes

| Message as shown | Cause | Fix |
|---|---|---|
| "Insufficient stock" and the tile is disabled | The product's balance is zero and negative stock is off | Enable `pos.allowNegativeStock` or restock |
| "Total mismatch: expected X, received Y" | A manual edit or a network fault | Reopen the payment dialog — the server recomputes |
| "The shift was closed during payment" | A concurrent close from another device | Open a new shift and take the payment again |
| The print dialog does not appear on Android | An older app build without the native print bridge | Update the Android app, then try again |
| "Allowed discount account is not configured" | `default_discount_allowed` is blank and the cart carries a discount | Bind the discount account in Default Accounts |

<AccordionGroup>
  <Accordion title="Is the sale lost if the power cuts?" icon="clock-rotate-left">
    No. The cart is saved in `localStorage`. After a restart it comes back as it was. A payment that never
    completed created no invoice in the first place, so take the payment again with confidence.
  </Accordion>
  <Accordion title="Why can't I find a product in the grid?" icon="magnifying-glass">
    The grid shows active products that carry a selling price only, capped at 200 results. Use the search
    field with the code or SKU — an unpriced product does not appear because it cannot be sold.
  </Accordion>
  <Accordion title="Why is no change amount shown?" icon="calculator">
    Change appears only in cash payment when the received amount exceeds the total. In mixed mode the
    difference is computed as credit, not as change.
  </Accordion>
</AccordionGroup>

---

<Tip>
Teach cashiers three shortcuts only: F2, F9, and F10 — enough to run the whole register from the keyboard.
This is faster than pointing at menus, and less error-prone under queue pressure.
</Tip>

---

<CardGroup cols={2}>
  <Card title="Shifts and the Z report" icon="clock-rotate-left" href="/en/10-pos/02-shifts">
    The other side of the screen: how the drawer is closed, reconciled, and its variance posted.
  </Card>
  <Card title="Settings and reports" icon="gear" href="/en/10-pos/03-settings-reports">
    The seven cashier behaviour keys and how to read your sales after closing.
  </Card>
  <Card title="Module overview" icon="cash-register" href="/en/10-pos/index">
    Where POS sits in the bigger picture and how it integrates with sales and accounting.
  </Card>
  <Card title="Warehouses and balances" icon="warehouse" href="/en/07-inventory/02-warehouses-stock">
    Where stock is deducted from and how to read the balance badge on a tile.
  </Card>
</CardGroup>

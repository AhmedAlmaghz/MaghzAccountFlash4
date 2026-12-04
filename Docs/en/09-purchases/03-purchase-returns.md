---
title: "Purchase Returns — Reversing the Invoice Without Deleting It"
sidebarTitle: "Purchase Returns"
description: "Sending goods back to a supplier: stock goes out, the supplier balance falls, and an opposing entry is issued — atomically at posting. The correct route to correct a posted purchase invoice."
slug: "en/09-purchases/03-purchase-returns"
group: "Purchases & Suppliers"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Purchase Returns — Reversing the Invoice Without Deleting It

![Purchase return list](../assets/purchases/returns.png)

<Info>
A posted invoice is not deleted. If you got a quantity or a price wrong, or damaged goods arrived, the only
correct route is a **purchase return**: a separate document running in the opposite direction — stock goes out,
the supplier balance falls, and an opposing entry balances. That preserves the audit chain and records what really
happened instead of erasing it.
</Info>

- **Route:** `/purchases/returns`
- **Numbering:** `PR-` automatically from document sequences
- **Posting:** an atomic operation — the entry, stock, and balance together or nothing

---

## Permissions

| Action | Permission |
|---|---|
| View the list and details | `purchases.view` |
| Create / edit a return | `purchases.create` / `purchases.edit` |
| Delete a draft | `purchases.delete` |
| Post a return | `purchases.post` |

---

## Why the return is the right answer

```mermaid
flowchart LR
    A["Posted invoice"] --> B{"You want to correct it"}
    B -->|"Delete"| C["Rejected · the document is fixed"]
    B -->|"Purchase return"| D["Opposing entry + stock out · + balance down"]
    D --> E["The log tells the whole story"]
    C --> F["No log and no correction"]
```

Deletion would have erased an invoice that has an entry in the ledger and a movement in stock — leaving both with
no document. A return leaves the invoice in place and adds the opposite event, so the accounting effect stays
consistent and traceable.

---

## The list

The table shows: return number, supplier, the **linked purchase invoice** if any, date, total, **reason**, status,
and action buttons.

- **Search** by return number and supplier name + status and supplier filters + server-side pagination.
- **Excel/PDF export** of the displayed results.

---

## The return form

| Field | Description | Required |
|---|---|---|
| **Return number** | `PR-` automatically from document sequences | Automatic |
| **Supplier** | The party the goods go back to | Yes |
| **Purchase invoice** | **An optional link** — when selected, its lines load to help | No |
| **Date** | The date the goods go back | Yes |
| **Lines** | Product, unit with its factor, returned quantity, unit price | Yes |
| **Reason** | Damage, non-conformance, surplus… appears in the entry and the list | Recommended |

<Note>
The invoice link is **optional** here, unlike a sales return where it is required. The reason: some returns happen
later under a general agreement with the supplier rather than against one specific invoice. But linking produces a
more accurate statement and truer aging — use it whenever you can.
</Note>

<Warning>
The reason is not a decorative field. It appears in the entry and the list, and it is read weeks later in a dispute
with the supplier. Write it precisely with the batch and date: "cooling damage — 2 cartons from the 2026-09-12
batch", not "damaged goods".
</Warning>

---

## Return lifecycle

| Status | Meaning | What you can do |
|---|---|---|
| **Draft** | Has affected nothing | Edit, delete, post |
| **Posted** | Stock left, the balance fell, and the entry issued | Read and print only |
| **Cancelled** | Cancelled before posting | Read only |

**Editing and deletion are for drafts only** — a posted return is a fixed accounting record.

---

## Posting effects (atomic)

```mermaid
flowchart TB
    A["Press post"] --> B["Opposing entry: · debit accounts payable / credit purchase returns"]
    A --> C["Outflow movements · in base units"]
    A --> D["Supplier balance falls · by the return total"]
    A --> E["Status flips to posted"]
    B --> F["One transaction"]
    C --> F
    D --> F
    E --> F
```

| Effect | Detail |
|---|---|
| **Purchase return entry** | Debit **accounts payable (supplier)** for the total / credit **purchase returns** — the opposite direction of the invoice |
| **Stock outflow** | Movements of type `out` referencing the return number + a quantity decrease in the base unit |
| **Supplier balance decrease** | Decreases by the return total — you owe less |
| **Status** | Flipped to **posted** inside the same transaction |

After posting, a later payment voucher settles the remaining outstanding amount, and the posted return is deducted
from the supplier balance in the statement and payables aging.

---

## Numeric example

Returning 2 damaged cartons of juice to Al-Khair from invoice `PINV-00030`:

<Steps>
  <Step title="Create the return">
    Purchases ← Returns ← "New return". The number appears automatically as `PRT-0004`.
  </Step>
  <Step title="Choose the supplier and invoice">
    "Al-Khair Distribution Stores" + invoice `PINV-00030` → its lines load (cartons at 6,000).
  </Step>
  <Step title="Set the quantity and reason">
    Returned quantity `2` cartons. Reason: "cooling damage — 2 cartons from the 2026-09-12 batch".
  </Step>
  <Step title="Save and review">
    Total 12,000. Saving produces draft `PRT-0004` with no effect.
  </Step>
  <Step title="Post">
    Outflow of 24 base pieces (2 × 12), and the supplier balance 635,240 − 12,000 = **623,240**.
  </Step>
</Steps>

The resulting journal entry:

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Accounts payable — Al-Khair | 12,000 | |
| Purchase returns | | 12,000 |

Open the supplier statement: you find the return line as a debit that reduces the running balance, and the payables
aging tab updated with the new outstanding amount.

---

## Fixed rules

| Rule | Detail |
|---|---|
| Opposite direction to the purchase | Opposing entry + stock out + supplier balance down |
| The invoice link is optional | But it gives a more accurate statement and aging |
| Outflow in the base unit | One returned carton = 12 pieces leaving stock |
| Posted is fixed | Correct with a new opposing return, not by editing the old one |
| The reason is documented | Appears in the entry and the list — make it clear |
| Posting is atomic | The entry, stock, and balance succeed together or roll back |

---

## Partial return versus full return

A return does not have to reverse the invoice entirely — you can send back one line or part of a quantity.

| Scenario | What you do | Effect |
|---|---|---|
| One damaged line on a 10-line invoice | A return with one line only | Stock decreases for that line alone, and the balance decreases by its value |
| 2 out of 20 cartons arrived | A return of quantity 2 on the same line | 24 base pieces leave, and the original invoice stays as it is |
| Cancelling the invoice entirely | A return with all lines at the same values | Reverses the total exactly, and both documents stay in the log |
| A price difference only, with no goods returned | Do not use a return — correct with adjustment entries | A return means goods actually leaving |

<Warning>
Do not return more than you received. A return exceeding the invoice quantity makes stock negative and the balance
opposite with no supporting document. If you want to adjust a price difference, that is an entry, not a return.
</Warning>

---

## Purchase return versus sales return — where they differ

| Aspect | Purchase return | Sales return |
|---|---|---|
| Link to the original document | **Optional** | Required, to a sales invoice |
| Party | Supplier (accounts payable) | Customer (accounts receivable) |
| Direction | Debit accounts payable / credit returns | Debit returns / credit accounts receivable |
| Stock | **Outflow** | **Inflow** |
| Numbering | `PRT-` | `SRT-` |

The essential difference is the stock direction: in a purchase you send goods back so they leave, and in a sale the
customer brings goods back so they enter. The entry follows the same direction in both cases.

---

## Common errors and fixes

| Message as shown | Cause | Fix |
|---|---|---|
| "Return not found or not in draft status" | Posting an already posted return | Check its status — it needs no second posting |
| "Cannot modify lines of a posted return." | Editing the lines of a posted return | Create an opposing return |
| "Cannot delete posted return. Cancel it first." | Deleting a non-draft return | Only drafts are deleted |
| The balance did not fall after saving | The return is a draft | Post it |
| Stock left an unexpected warehouse | Posting works on the default warehouse | Move the effect with a stock transfer or adopt that warehouse deliberately |
| The return exceeds the supplier balance | You returned more than you actually bought | Review the quantities — the balance may go negative, meaning an advance payment |

<AccordionGroup>
  <Accordion title="Why can I not edit a return after posting it?" icon="lock">
    Because it created a stock movement and an entry. Editing it would mean an entry that does not match the
    movement. The right way: an opposing return that cancels its effect, then a new return with the correct
    quantity — and the log stays honest.
  </Accordion>
  <Accordion title="Must a return be linked to an invoice?" icon="receipt">
    It is not required, but it is better. Linking makes the supplier statement match their invoices and makes
    payables aging accurate — without the link the original invoice stays fully outstanding and aging appears higher
    than reality.
  </Accordion>
  <Accordion title="How does this differ from a stock adjustment?" icon="warehouse">
    A return concerns a **supplier** and creates an opposing liability. A stock adjustment concerns an **internal
    difference** (count, damage, loss) and does not touch any supplier balance. Choose by the real cause of the outflow.
  </Accordion>
</AccordionGroup>

---

<Tip>
Review the "draft" filter weekly. A forgotten draft return means excess stock in the system and a supplier balance
higher than reality — two of the most repeated month-end errors.
</Tip>

---

<CardGroup cols={2}>
  <Card title="Purchase invoices" icon="file-invoice" href="/en/09-purchases/02-invoices-orders">
    The original document whose effect the return reverses — and why it is not deleted.
  </Card>
  <Card title="Suppliers" icon="truck" href="/en/09-purchases/01-suppliers">
    The statement of account and aging where the return's effect appears immediately.
  </Card>
  <Card title="Stock adjustments" icon="warehouse" href="/en/07-inventory/03-adjustments">
    The right route for internal differences that concern no supplier.
  </Card>
</CardGroup>

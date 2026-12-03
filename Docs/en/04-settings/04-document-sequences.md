---
title: "Document Numbering"
sidebarTitle: "Document Numbering"
description: "An independent sequence per document type: prefix, suffix, current number, increment, and padding, with a preview of the next number before it is issued."
slug: "en/04-settings/04-document-sequences"
group: "Settings"
language: "en"
created: 2026-09-12
version: "0.36.18"
author: "Ahmed Almaghz"
---

# Document Numbering

![Document numbering screen](../assets/settings/document-sequences.png)

<Info>
Every document you issue — invoice, voucher, purchase order, work order — pulls its number from an **independent sequence**
on this page at creation. Here you set the full shape of the number (for example `INV-2026-00042`) and verify the next
number before committing to it. Understanding this page saves you numbering errors that are hard to fix later, because
a number is issued once and never comes back.
</Info>

- **Location:** Sidebar ← Settings ← Document Numbering
- **Route:** `/settings/document-sequences`

```mermaid
sequenceDiagram
    participant U as User
    participant M as Module (sales/purchases/inventory)
    participant S as Sequence
    participant D as Document
    U->>M: Create an invoice
    M->>S: Request the next number
    S-->>M: New number (prefix + padding + suffix)
    M->>D: Save the document with its number
    Note over S: The number is issued once and is not returned on deletion
```

## Access and permissions

| Action | Permission |
|---|---|
| View the sequences and the preview button | `settings.view` |
| Edit sequence fields and enable/disable | `settings.edit` |

Every edit is written to the audit log.

## Fields (per document type)

| Field | Description | Example |
|---|---|---|
| Prefix | The fixed text at the start of the number | `INV-` |
| Suffix | Optional text at the end of the number | `-Y` |
| Start number | The number the sequence begins at | 1000 |
| Current number | The last number issued — can be edited manually to jump to a specific number | 1041 |
| Increment step | How much the number increases per new document | 1 |
| Zero padding length | How many digits the numbers are padded to from the left | 5 → `00042` |
| Annual reset | When enabled, the year token in the prefix/suffix is replaced with the current year automatically | ✓ |
| Active | An on/off switch for the sequence | ✓ |

<Warning>
**Annual reset is not a counter that returns to zero.** When enabled, the system replaces the `YYYY` (or `YY`) token
in the prefix and suffix with the current year, but **the serial number continues** unchanged. If you want a renewed
annual numbering (00001 every year) edit the "current number" manually at the start of the year, or put `YYYY` in the
prefix so the number carries the year and each year's archive stays distinct.
</Warning>

## Buttons and actions

| Button | Function |
|---|---|
| **Preview** (eye) | Shows **the next number** exactly as it will be issued (prefix + padding + suffix) without issuing it — it consumes no number |
| **Edit** | Unlocks the row's fields for editing |
| **Save** | Saves the row's edits and writes them to the audit log |
| **Active switch** | Toggles the sequence between active and inactive immediately |

## How the final number is built

```
prefix + [current number + increment step, zero-padded] + suffix
```

If the prefix does not end with a dash, the system adds a single separator automatically (it does not duplicate the dash).

| Case | Setting | Result |
|---|---|---|
| Normal padding | prefix `INV-`, current number 41, padding 5 | `INV-00041` |
| With suffix | prefix `INV-`, suffix `-Y`, padding 5 | `INV-00042-Y` |
| With year | prefix `INV-YYYY-`, padding 5 | `INV-2026-00001` |

## Document types and prefixes

Numbering is **entirely independent per type**: the `INV-` counter never interacts with `PINV-`.

| Prefix | Document type | Module |
|---|---|---|
| `INV-` | Sales invoice | Sales |
| `PINV-` | Purchase invoice | Purchases |
| `QOT-` | Quotation | Sales |
| `PO-` | Purchase order | Purchases |
| `SRT-` | Sales return | Sales |
| `PRT-` | Purchase return | Purchases |
| `ADJ-` | Stock adjustment | Inventory |
| `TRF-` | Stock transfer | Inventory |
| `POS-` | POS receipt | POS — **independent of `INV-`** |
| `WO-` | Work order | Manufacturing |
| `JV-` | Journal entry | Accounting |
| `RV-` | Receipt voucher | Accounting |
| `PV-` | Payment voucher | Accounting |
| `PAY-` | Payroll run | HR |
| `FA-` | Fixed asset | Accounting |
| `CUS-` | Customer | CRM |
| `SUP-` | Supplier | CRM |
| `EMP-` | Employee | HR |
| `PRD-` | Product | Inventory |

<Note>
The return prefixes `SRT-` and `PRT-` are the database defaults; some older installations may show `SR-` or `PR-` if
they were edited manually. The prefix is free text — what matters is that it stays constant.
</Note>

## Sequences with special requirements

| Document | Sequence | Note |
|---|---|---|
| Sales invoice / quotation / return | `sales_invoice` / `quotation` / `sales_return` | At creation, immediately |
| Purchase invoice / purchase order / return | `purchase_*` | At creation, immediately |
| **Receipt voucher / payment voucher** | `receipt_voucher` / `payment_voucher` | **The voucher fails if no number is available** — an inactive or unconfigured sequence means the voucher is not saved |
| POS receipt | `pos_receipt` | Independent of sales invoices |
| Stock adjustment/transfer, work order | `stock_adjustment` / `inventory_transfer` / `work_order` | At creation |
| Fixed asset | `fixed_asset` | Independent numbering with the `FA-` code |

## Workflow

<Steps>
  <Step title="Choose the document type">
    Find the "Sales invoice" row in the table. Each row is a completely independent type.
  </Step>
  <Step title="Click edit">
    The row's fields become direct inputs: prefix, suffix, start number, current number, step, padding.
  </Step>
  <Step title="Set the shape">
    An example of a clean start: prefix `INV-`, start number `1000`, current number `1000`, step `1`, padding `5`.
  </Step>
  <Step title="Decide on annual reset">
    Enable it only if you want the year inserted in the prefix/suffix. Remember that it does not return the counter to zero.
  </Step>
  <Step title="Save, then preview">
    Click "Preview" and confirm the next number appears as you want (`INV-01000`) before issuing any real document.
  </Step>
  <Step title="Issue a test document">
    It should take `INV-01000`, and the next `INV-01001`. If not, review the current number, step, and padding.
  </Step>
</Steps>

**Manual renumbering:** if you have numbered paper records up to `INV-00500`, set "current number" to 500 and save —
the next invoice will be `INV-00501`.

## Important rules

- **The number is issued at creation** and never reused: deleting an invoice does not return its number to the counter.
- **Preview consumes no number** — safe at any time.
- **Vouchers do not work with an inactive sequence.** Deactivate a sequence only if you are certain its module will not issue documents of that type.
- **Editing "current number" is your responsibility:** a number lower than the last issued causes an apparent duplicate.
- **Numbering is independent per type and per company** — no overlap between types or companies.
- **The start number does not always move the current counter automatically**; set "current number" explicitly along with it.

## Common mistakes

<AccordionGroup>
  <Accordion title="'Could not generate voucher number' when saving a receipt voucher" icon="receipt">
    The `receipt_voucher` sequence is inactive or unconfigured. Enable it with the active switch, or edit its row and save
    to configure it. The voucher is not saved without a number.
  </Accordion>
  <Accordion title="Preview shows an error message" icon="magnifying-glass">
    The sequence is not configured for this type. Click "Edit" then "Save", or refresh the page to load the latest data.
  </Accordion>
  <Accordion title="Numbers run consecutively with no zeros (INV-1, INV-2)" icon="arrow-down-wide-short">
    The padding length is 0. Change it to 4 or 5 so it shows `INV-0001`.
  </Accordion>
  <Accordion title="A new invoice reused an old number" icon="arrows-rotate">
    "Current number" was manually reduced to a lower value. Raise it above the last issued number.
  </Accordion>
  <Accordion title="Numbers jump in large steps" icon="calculator">
    The increment step is greater than 1 by mistake. Set it back to 1.
  </Accordion>
  <Accordion title="The active switch does not appear" icon="lock">
    You are missing `settings.edit`. The switch is hidden, not disabled.
  </Accordion>
</AccordionGroup>

## Tips

- Use 4 to 5 digits of padding; it sorts numbers correctly when exporting to `Excel` and unifies the look of documents.
- Put `YYYY` in the prefix instead of relying on annual reset if your tax system requires a number carrying the year.
- Do not change the prefix after issuing invoices with it unless there is a strong administrative reason — varying prefixes complicate archive searches.
- Preview the number before the first document of a new year to verify how the year appears in the numbering.

<CardGroup cols={2}>
  <Card title="Company Information" icon="building" href="/en/04-settings/01-company">
    The fiscal year start that annual numbering decisions are built on.
  </Card>
  <Card title="Sales Invoices" icon="file-invoice" href="/en/08-sales/02-invoices">
    The first consumer of numbers from the `sales_invoice` sequence.
  </Card>
  <Card title="Vouchers" icon="receipt" href="/en/06-accounting/03-vouchers">
    Receipt and payment vouchers that fail when their sequence is inactive.
  </Card>
  <Card title="POS" icon="cash-register" href="/en/10-pos/01-terminal">
    Receipt numbering independent of sales invoices.
  </Card>
</CardGroup>

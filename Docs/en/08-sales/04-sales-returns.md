---
title: "Sales Returns — Returning Goods and Reversing the Effect"
sidebarTitle: "Sales Returns"
description: "Goods returned by a customer against a posted invoice: puts stock back, reduces the customer receivable, and reverses VAT and cost of sale — in one transaction at posting."
slug: "en/08-sales/04-sales-returns"
group: "Sales & Collections"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Sales Returns — Returning Goods and Reversing the Effect

![Sales return list](../assets/sales/returns.png)

<Info>
A posted invoice is neither edited nor deleted — and that is the right decision. But goods really do come back:
a manufacturing defect, damage in transit, or a customer refusal. The return is the document that reverses the
invoice's effect **in full**: the goods go back to stock, the receivable falls, and VAT and cost of sale are
reversed. All with a clear documentary reference instead of a silent edit.
</Info>

- **Access:** Sales ← Returns (`/sales/returns`)
- **Permissions:** `sales.view` to view, `sales.create` / `sales.edit` to create and edit, `sales.delete` to delete a draft, **`sales.post` to post**
- **Number prefix:** `SR-` from document sequences (`document_type = sales_return`)

---

## The list

| Column | Description |
|---|---|
| Return number | `SR-00006` |
| Customer | Inherited from the original invoice |
| **Original invoice** | The number of the linked posted invoice |
| Date | The date the goods came back |
| Total | The return value |
| **Reason** | Required — appears in the entry and the list |
| Status | Draft / posted / cancelled |

- **Search** by return number, customer, and invoice number, a **status filter**, a **customer filter**, and **pagination**.
- **Excel/PDF export** of the displayed results.

---

## Return screen

### Fields

| Field | Description | Required |
|---|---|---|
| **Return number** | Auto-generated with the `SR-` prefix | Automatic |
| **Original invoice** | Choose a **posted** invoice — **its lines load automatically** after selection | Yes |
| **Customer** | **Fixed** from the original invoice — not selected manually | Automatic |
| **Date** | The date the goods came back | Yes |
| **Currency + exchange rate** | Inherited from the invoice, with a base-currency equivalent preview | Yes |
| **Payment type** | Cash/credit as on the original invoice | Yes |
| **Lines** | Product, unit with its factor, returned quantity, unit price | Yes |
| **Reason** | **Required** — defect, damage, refusal… appears in the entry and the list | Yes |
| **Reference / notes** | The `reference` field and additional detail | Optional |

The return price is built on the original invoice price (after its discount) — and can be edited per your policy.

<Note>
`invoiceId` in the data schema is **optional**, which technically allows a return with no source invoice (legacy
cases or administrative adjustments). The supported path shown in the screen is a return **against a posted
invoice**: it is what lets the module restore the original cost of the stock instead of estimating it.
</Note>

---

## Document lifecycle

```mermaid
stateDiagram-v2
    [*] --> Draft: Save
    Draft --> Posted: Post sales.post
    Draft --> Cancelled: Cancel
    Posted --> [*]
    Cancelled --> [*]
    note right of Draft : Editing and deletion allowed — zero effect
    note right of Posted : Full reversal of effect — fixed record
```

| Status | Meaning | What you can do |
|---|---|---|
| **Draft** | Has affected nothing | Edit, delete, **post** |
| **Posted** | The entry issued, stock came back, and the customer balance fell | Read and print only |
| **Cancelled** | Cancelled before posting | Read only |

**Editing and deletion are for drafts only** — a posted return is a fixed accounting record.

---

## Posting effects — one transaction

```mermaid
flowchart LR
    A["Return SR-00006 · 1 carton = 12 units"] --> B["Return entry"]
    A --> C["Inflow movement · +12 base units"]
    A --> D["Customer receivable · −9,000"]
    B --> E["Debit sales returns"]
    B --> F["Debit output tax · (VAT reversal)"]
    B --> G["Credit accounts receivable"]
    C --> H["Stock returns at its cost · debit inventory / credit cost"]
```

| Effect | Detail |
|---|---|
| **Return entry** | Debit "Sales returns" + debit "Output tax" (VAT reversal) / credit "Accounts receivable" for the total |
| **Cost reversal** | Debit "Inventory" / credit "Cost of goods sold" for the cost of the returned goods |
| **Stock return** | An **inflow** movement per line referencing the return number, in the base unit |
| **Customer balance decrease** | Decreases by the return total |
| **Status** | Flipped to **posted** inside the same transaction |

<Warning>
A return does not in every case put goods back into the warehouse they left from. The inflow movement is
directed according to available warehouse balances, and may end up in a warehouse different from the invoice's.
If that matters to your business (defective goods returning to a quarantine store), check the movement after
posting and move it with a documented transfer.
</Warning>

---

## Numeric example

A damaged carton of juice came back from invoice `INV-00052` (carton price 9,000, VAT 15%):

<Steps>
  <Step title="Open a new return">
    Sales ← Returns ← **New return**. The number appears as `SR-00006`.
  </Step>
  <Step title="Choose the original invoice">
    `INV-00052` — its lines load automatically (juice cartons at 9,000), and the customer "Al-Noor" is fixed.
  </Step>
  <Step title="Set the quantity and reason">
    Returned quantity `1` carton, reason "packaging damage — photographed in attachments".
  </Step>
  <Step title="Save as draft">
    Draft `SR-00006` — nothing has changed yet.
  </Step>
  <Step title="Inspect the goods, then post">
    Physically inspect the goods before pressing **Post**.
  </Step>
</Steps>

| Effect | Detail |
|---|---|
| Stock | **+12** base units return, a movement referencing `SR-00006` |
| Customer balance | 489,665 − 10,350 = **479,315** YER |

| Account | Debit (YER) | Credit (YER) |
|---|---:|---:|
| Sales returns | 9,000 | |
| Output tax (reversal) | 1,350 | |
| Accounts receivable — Al-Noor | | 10,350 |
| Inventory (returned goods) | At cost | |
| Cost of goods sold (reversal) | | At cost |

The customer statement opens a credit line "return `SR-00006`", and the running balance is updated.

<Note>
The two cost lines appear only if the invoice has a frozen cost. If the invoice cost was zero (a sale before the
purchase invoice was entered), there is nothing to reverse — and the cause is the cost of the sale itself, not
the return.
</Note>

---

## Key rules

| Rule | Detail |
|---|---|
| The reason is required | A return without a documented reason is not accepted — it is the first thing asked about months later |
| Return against an invoice | Built on a posted invoice, so it restores the original cost instead of estimating it |
| The customer is fixed | Inherited from the original invoice and prevents human error |
| Return in the base unit | One returned carton = 12 base units going back to stock |
| Posted is fixed | Correct with a new opposing return, not by editing |
| The effect is a full reversal | Opposing entry + stock back + receivable down + VAT reversed — in one transaction |

---

## When a return is the wrong tool

<AccordionGroup>
  <Accordion title="The goods came back damaged and are unfit for sale" icon="triangle-exclamation">
    A return puts them back into stock **as a saleable quantity**. If they are not saleable, enter the return
    first (to close the receivable and reverse the revenue), then a **stock adjustment** to write off the
    quantity. Two steps with two clear documents, not one document that mixes them.
  </Accordion>
  <Accordion title="The customer wants a replacement, not a refund" icon="arrows-rotate">
    Create a return for the value of the goods coming back, then a new invoice for the replacement. Do not edit
    the original invoice: editing is forbidden after posting, and a replacement is two document movements, not one.
  </Accordion>
  <Accordion title="The invoice itself was wrong from the start" icon="file-invoice">
    If it is a draft, fix or delete it. If it is posted, create a return for the full value (not partial), then a
    new correct invoice. Do not try to "edit" a posted invoice in any way.
  </Accordion>
  <Accordion title="The customer is cash and the return refunds cash" icon="cash-register">
    The return reverses the receivable or the cash account according to the payment type inherited from the
    invoice. If the original was cash, the effect is on the cash account directly — check the cash flow report
    after posting to confirm it appears on the right date.
  </Accordion>
</AccordionGroup>

---

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| "Return not found or not in draft status" | Posting an already posted return | Check its status from the list |
| "Cannot modify lines of a posted return." | Editing the lines of a posted return | Create an opposing return |
| "Cannot change status of a posted return." | Trying to flip the status of a posted return | The status is protected after posting |
| "Cannot delete posted return. Cancel it first." | Deleting a non-draft return | Only drafts are deleted |
| The invoice does not appear in the pick list | The invoice is a draft, or cancelled | Choose from posted invoices |
| The balance dropped more than expected | The return equals the full outstanding amount | Expected — review the statement line by line |
| "Tax period is closed" | The return date falls inside a closed period | Change the date or open the period |

---

## Tips

- **Document the reason in reviewable detail** ("packaging damage — batch `PRD-00012`") — a vague note helps no one two months later.
- **Inspect returned goods before posting.** Posting puts them back into stock as a saleable quantity.
- **Review the "draft" filter daily.** A forgotten return means a customer balance higher than reality and stock lower.
- **Check the statement after posting** — the return line and the running balance are the visual proof the reversal is right.
- **If the return is to be replaced**, create a new invoice for the replacement instead of trying to edit the return.

---

<CardGroup cols={2}>
  <Card title="Sales invoices" icon="receipt" href="/en/08-sales/02-invoices">
    The original invoice whose effect the return reverses.
  </Card>
  <Card title="Customers" icon="users" href="/en/08-sales/01-customers">
    The statement of account and receivables aging after the return.
  </Card>
  <Card title="Stock adjustments" icon="arrows-rotate" href="/en/07-inventory/03-adjustments">
    Damaged goods unfit for sale are written off by an adjustment, not a return.
  </Card>
  <Card title="Default accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    `default_sales_returns` and `default_vat_output`, which the return entry reads.
  </Card>
</CardGroup>

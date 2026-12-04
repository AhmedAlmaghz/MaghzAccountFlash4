---
title: "Sales — The Complete Sales Cycle"
sidebarTitle: "Sales"
description: "From customer and quotation to the posted invoice and returns — entry, stock, and receivable that all happen together or roll back together."
slug: "en/08-sales/index"
group: "Sales & Collections"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Sales — The Complete Sales Cycle

![Sales hub with live counters](../assets/sales/hub.png)

<Info>
**The sales module turns an order into a document.** Everything after that — the entry, the goods leaving,
the customer's receivable — follows a single decision: posting. The module is built around that decision:
nothing moves before it, and everything moves after it in one transaction. This page is the module's entry
point and its rulebook, not a screen guide.
</Info>

- **Access:** Sales (`/sales`)
- **Permissions:** `sales.view` to view, `sales.create` / `sales.edit` to create and edit, `sales.delete` to delete a draft, **`sales.post` to post**, `sales.own` for a rep's own documents only

---

## The sales cycle

```mermaid
flowchart LR
    A["Customer · CUS-"] --> B["Quotation · QOT-"]
    B -->|Convert| C["Sales invoice · INV-"]
    A --> C
    C -->|"Post (sales.post)"| D["Journal entry · + stock out · + receivable"]
    D --> E["Receipt voucher · RV-"]
    D -->|Return| F["Sales return · SR-"]
    F --> G["Stock in · + entry reversal · − receivable"]
    E --> H["Invoice paid · or partly paid"]
```

| Stage | Document | Effect at posting |
|---|---|---|
| **1. Customer** | `CUS-` file | An opening balance posted once only |
| **2. Quotation** | Quotation `QOT-` | **No effect** in any status |
| **3. Invoice** | Invoice `INV-` | Entry + stock out + receivable increase (or cash account for cash sales) |
| **4. Collection** | Receipt voucher `RV-` | Receivable decreases + invoice status changes |
| **5. Return** | Return `SR-` | Stock in + entry reversal + receivable decrease |

<Warning>
**A quotation is not an invoice, and a draft is not a sale.** A quotation moves nothing even when "accepted",
and an invoice moves nothing even when its lines are complete. The real effect starts the moment of **posting**
only. Do not plan your stock on drafts.
</Warning>

---

## Roles and permissions

| Role | What they see | Note |
|---|---|---|
| `sales_rep` | Only their own documents (`sales.own` + `sales.create`) | Filtered at query level by `created_by` |
| `accountant` | All invoices | Holds `sales.post` for posting and collection |
| `manager` / `admin` | Everything | Plus deletion and full editing |
| `viewer` | View only | No create or post buttons |

<Note>
`sales_rep` does not hold full `sales.view` — they see the Sales section in the sidebar and can create documents,
but they do not see their colleagues' documents. This is deliberate isolation, not a filtering bug.
</Note>

---

## Module pages

<CardGroup cols={2}>
  <Card title="Customers" icon="users" href="/en/08-sales/01-customers">
    The customer file, credit limit, opening debit balance, statement of account, and receivables aging.
  </Card>
  <Card title="Sales invoices" icon="receipt" href="/en/08-sales/02-invoices">
    The central document: lines and units, header-level discount and VAT, and atomic posting.
  </Card>
  <Card title="Quotations" icon="tag" href="/en/08-sales/03-quotations">
    The negotiation document that becomes an invoice in one click while keeping its lines.
  </Card>
  <Card title="Sales returns" icon="arrows-rotate" href="/en/08-sales/04-sales-returns">
    Return goods with the entry reversed and the receivable reduced in one transaction.
  </Card>
</CardGroup>

---

![Commissions — rep commissions computed from invoices](../assets/reports/sales-commission.png)

## Module structure

```mermaid
mindmap
  root((Sales))
    Customers
      CUS-
      Opening debit balance
      Statement of account
      Receivables aging
    Invoices
      INV-
      Draft to posted
      Header discount and VAT
      Duplicate guard
    Quotations
      QOT-
      Expiry date
      Convert to invoice
    Returns
      SR-
      Against a posted invoice
      Full reversal of effect
```

---

## Governing rules

| Rule | Detail |
|---|---|
| **A draft has no effect** | No entry, no stock movement, no balance before posting |
| **Posting is atomic** | The entry, stock, and customer balance succeed together or everything rolls back |
| **Cash invoices** | Marked paid at posting and have no effect on the customer balance |
| **Stock in the base unit** | A carton line deducts `quantity × conversion factor` frozen with the line |
| **Posted is protected** | Editing and deletion are for drafts only; a posted document is corrected by a return |
| **Receivables are live** | Customer balance = opening + posted invoices − collections − posted returns |
| **VAT at the header** | No line-level discount or VAT since `v0.36.8/9` |
| **`reference` for paper** | The customer's paper invoice number is entirely separate from the internal document number |

---

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| "Cannot delete posted invoice. Cancel it first." | Trying to delete a posted invoice | Correct with a sales return |
| "Cannot modify lines of posted invoice…" | Editing posted lines | Create a new invoice or a return |
| The "duplicate document" window blocked the save | The duplicate guard detected an exact match | Review similar invoices — do not save twice |
| The customer balance did not move after saving | The invoice is a draft | Post the invoice |
| A rep cannot see colleagues' invoices | The `sales_rep` role sees its own documents only | Expected — use an accountant role for full review |
| A cash invoice appears as a debt | The saved payment type is not cash | Check the payment type on the invoice |
| "Allowed discount account is not configured" | `default_discount_allowed` is blank and the invoice carries a discount | Bind it in Default Accounts |

---

## What to know before your first invoice

| Item | Why it matters |
|---|---|
| **The customer exists and is active** | The list shows active customers only; an inactive customer does not appear at invoicing |
| **The product has a base unit and sound factors** | The wrong unit takes the wrong quantity out of stock without warning |
| **The warehouse exists and holds stock** | Posting deducts from the warehouse with the highest balance; with no balance the quantity goes negative per policy |
| **`default_debtors`, `default_sales`, and `default_vat_output` are bound** | Missing bindings stop posting with "Required accounts not found" |
| **The tax period and fiscal year are open** | Posting with a date inside a closed period is rejected |
| **A cash account exists for a cash invoice** | Without it, saving is rejected before posting even starts |

<AccordionGroup>
  <Accordion title="Why was my posting rejected with “Required accounts not found”?" icon="triangle-exclamation">
    Because a required key in Default Accounts is blank: `default_debtors`, `default_sales`, or
    `default_vat_output`. Bind it under Settings ← Default Accounts, then post again.
  </Accordion>
  <Accordion title="Why did the quantity appear in the base unit although I sold by the carton?" icon="box">
    Because stock is always stored in the base unit. Selling two cartons at factor 12 deducts 24 base units —
    this is not a display error but the core of the model.
  </Accordion>
  <Accordion title="Why can I not edit a posted invoice?" icon="lock">
    Because the entry, stock, and receivable were built on it. The correct correction is a **sales return** that
    reverses the effect entirely, then a new invoice if needed.
  </Accordion>
  <Accordion title="Does editing an order price after invoicing have an effect?" icon="clock-rotate-left">
    No. Unit prices are read at the moment the line is entered and frozen with it. A later price change applies
    to new lines only.
  </Accordion>
</AccordionGroup>

---

## Related reports

| Report | What it answers |
|---|---|
| **Detailed sales invoices** | What did we sell, to whom, and at what discount and VAT during the period? |
| **AR aging** | How much is owed to us, since when, and in which aging bucket? |
| **Customer statement** | What is every movement of this customer and its running balance? |
| **Output tax summary** | How much sales tax is due in the period? |
| **Sales profitability** | What is each invoice's margin after its frozen cost? |

---

![Sales analysis — period revenue broken down by customer and product](../assets/reports/sales-analysis.png)

## Tips

- **Start with a quotation for a new customer** — conversion inherits the lines and prices without retyping.
- **Watch the "Drafts" card daily** — a forgotten invoice means unrecorded revenue and undeducted stock.
- **Fill the due date accurately** — receivables aging is built on it, and lateness shows on the printout.
- **For a quick cash sale**, consider **POS** instead of a full invoice.
- **Comment on every document with a meaningful note** — it appears on the printout and the statement, and
  explains the decision later.

---

<CardGroup cols={2}>
  <Card title="Inventory" icon="warehouse" href="/en/07-inventory/index">
    Where the goods come from and how their balances are tracked after every posting.
  </Card>
  <Card title="Default accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    The accounts read by the invoice and return entries.
  </Card>
  <Card title="Point of sale" icon="cash-register" href="/en/10-pos/index">
    Fast cash sales with a shift and a thermal printer.
  </Card>
  <Card title="VAT" icon="percent" href="/en/04-settings/03-vat">
    The default rate and how to control VAT display on invoices.
  </Card>
</CardGroup>

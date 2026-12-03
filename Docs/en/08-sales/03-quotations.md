---
title: "Quotations — From Negotiation to Invoice"
sidebarTitle: "Quotations"
description: "A non-binding negotiation document with no accounting or stock effect, whose lines convert in one click into a new sales invoice with its own number — and an expiry date that protects your prices."
slug: "en/08-sales/03-quotations"
group: "Sales & Collections"
language: "en"
created: 2026-09-12
version: "0.36.19"
author: "Ahmed Almaghz"
---

# Quotations — From Negotiation to Invoice

![Quotation list](../assets/sales/quotations.png)

<Info>
The quotation is the only document in the sales module that **moves nothing**: no stock, no entry, no
receivable. Its value is that it separates negotiation from commitment. You agree prices in a document, then
convert it into an invoice when the customer accepts — the lines move as they are into a new document with its
own number.
</Info>

- **Access:** Sales ← Quotations (`/sales/quotations`)
- **Permissions:** `sales.view` to view, `sales.create` / `sales.edit` to create and edit, `sales.delete` to delete a draft
- **Number prefix:** `QOT-` from document sequences

---

## The list

| Column | Description |
|---|---|
| Quotation number | `QOT-00009` |
| Customer | From the active customer list |
| Date | The issue date |
| **Expiry date** | After it, the quotation becomes non-binding |
| Total | The quotation value |
| Status | Draft / sent / accepted / rejected / converted |

- **Search** by quotation number and customer name, a **status filter**, a **customer filter**, and server-side **pagination**.
- **Excel/PDF export** and **printing** the quotation as a formal document with company branding.

---

## New quotation screen

### Fields

| Field | Description | Required |
|---|---|---|
| **Quotation number** | Auto-generated with the `QOT-` prefix | Automatic |
| **Customer** | From the active customer list | Yes |
| **Date** | Prefilled with today | Yes |
| **Expiry date** | The date after which the quotation becomes non-binding | Recommended |
| **Proposed payment type** | Cash / credit — inherited by the invoice on conversion | Optional |
| **Currency + exchange rate** | As in the invoice, with a base-currency equivalent preview | Yes |
| **Reference** | The `reference` field for the customer's paper reference (RFQ, tender) | Optional |
| **Notes** | Terms and negotiation — carried over to the invoice on conversion | Optional |

### Lines

| Field | Description |
|---|---|
| **Product** | From the active product list |
| **Unit** | A multi-unit picker — choosing the carton pulls in its own selling price |
| **Quantity** | In the line's unit |
| **Unit price** | Freely editable — negotiating prices |

<Note>
There is no line-level discount field in the current quotation editor, and no separate header discount. The
negotiation tool is the **unit price** itself: lower it on the line to give the customer what you want. VAT is
computed on the net subtotal at the header level as in the invoice, and is recomputed on conversion into a new
invoice.
</Note>

---

## Quotation lifecycle

```mermaid
stateDiagram-v2
    [*] --> Draft: Save
    Draft --> Sent: Send to customer
    Draft --> Converted: Direct conversion
    Sent --> Accepted: Customer approval
    Sent --> Rejected: Customer rejection
    Accepted --> Converted: Convert to invoice
    Rejected --> [*]
    Converted --> [*]
    note right of Draft : All fields editable
    note right of Converted : Closed — linked to the invoice
```

| Status | Meaning | What you can do |
|---|---|---|
| **Draft** | Created and not yet sent | Edit, delete, send, convert, print |
| **Sent** | Reached the customer, awaiting their reply | Edit, accept/reject, convert, print |
| **Accepted** | The customer approved the quotation | Read and print — convert it to an invoice |
| **Rejected** | The customer declined | Read only — archive |
| **Converted** | Became a sales invoice | Read only — linked to the invoice |

---

## The "Convert to invoice" button

```mermaid
flowchart LR
    A["Quotation QOT-00009 · 5 cartons @ 9,000"] -->|Convert| B["New invoice INV-… · copied lines + their factors"]
    B --> C["Draft — no effect"]
    C -->|Add VAT then post| D["Entry + stock + receivable"]
    A --> E["Quotation status: converted"]
    B -.Notes point to.-> A
```

| Step | Detail |
|---|---|
| **Invoice creation** | A new document with its own `INV-` number — it does not keep the quotation number |
| **Line copy** | Products and units with their frozen factors, quantities, and prices |
| **Header carry-over** | Customer, payment type, currency, and exchange rate |
| **Trace reference** | The invoice notes carry the original quotation number |
| **Quotation status flip** | To **converted**, closing it for editing — an atomic reservation that prevents a double conversion |

<Warning>
Do not expect the resulting invoice to be ready to post. Conversion copies the totals as saved in the quotation,
and the invoice starts as a **draft**: review the lines, set the discount and VAT on its header, then post.
Automatic posting on conversion is deliberately absent — human review before the goods move.
</Warning>

<Note>
The reservation happens **before** the invoice is created. This prevents the old case where conversion created an
invoice and then failed to flip the status, leaving the quotation convertible again — and duplicate invoices
appeared silently. Now one quotation means one invoice.
</Note>

---

## Numeric example

<Steps>
  <Step title="Create the quotation">
    Sales ← Quotations ← **New quotation**. The number is `QOT-00009`. Customer "Al-Noor Trading Est.".
  </Step>
  <Step title="Enter the terms">
    Date `2026-09-12`, expiry `2026-09-30`, payment type **credit**.
  </Step>
  <Step title="Add the line">
    Product "Orange Juice", unit **carton**, quantity `5`, unit price `9,000`.
    Subtotal `45,000`.
  </Step>
  <Step title="Document the terms">
    Notes: "Quotation valid 30 days — delivery from Main Warehouse".
  </Step>
  <Step title="Save and send">
    Draft `QOT-00009` — no entry and no stock movement. Send it and update the status to **sent**.
  </Step>
  <Step title="Convert after acceptance">
    Press **Convert to invoice** after the customer approves.
  </Step>
  <Step title="Finish the invoice">
    The new invoice is a draft with the same carton line, its notes carry the `QOT-00009` reference, and the
    quotation status is now **converted**. Add VAT, then **post**.
  </Step>
</Steps>

| Document | Number | Effect |
|---|---|---|
| Quotation | `QOT-00009` | Nothing |
| Invoice (draft) | `INV-00053` | Nothing yet |
| Invoice (posted) | `INV-00053` | Entry + outflow of 60 base units + receivable |

VAT in the resulting invoice depends on the company setting at posting time, not on the quotation date. A
quotation valid for a month may be posted at a VAT rate that changed in the meantime — so review the total on
the invoice before posting.

---

## Quotation versus invoice

| Aspect | Quotation | Sales invoice |
|---|---|---|
| **Nature** | A non-binding offer | A sales commitment |
| **Accounting effect** | None | An entry at posting |
| **Stock effect** | None | Outflow at posting |
| **Receivable** | None | A debt on the customer |
| **Number** | Its own `QOT-` | A new `INV-` on conversion |
| **Effect on tax reports** | Does not appear | Appears after posting only |

The working rule: **do not treat a quotation as a sale.** A customer who "agreed verbally" has not bought yet;
the commitment begins when the invoice is posted, not when the quotation is saved.

<AccordionGroup>
  <Accordion title="Can a converted quotation be edited?">
    No. The **converted** status is closed because it points to an existing invoice. Edit the resulting invoice
    itself — while it is a draft — not the quotation.
  </Accordion>
  <Accordion title="What happens if the customer is deleted after the quotation is created?">
    A customer with linked documents is not deleted. Deactivate it instead, and the quotation stays readable and
    printable while disappearing from pick lists.
  </Accordion>
  <Accordion title="Does a quotation consume the credit limit?">
    No. The credit limit is measured against posted invoices only. A large quotation reserves nothing from the
    customer balance — a good reason not to rely on it for financial planning.
  </Accordion>
  <Accordion title="Why did the invoice total differ from the quotation total?">
    Because the invoice recomputes VAT with the company setting at posting time, and any manual change to the
    lines after conversion changes the total. Always review the total line on the invoice before posting.
  </Accordion>
</AccordionGroup>

---

## Printing and export

- **Print:** a formal quotation document with company letterhead, customer data, the lines table with units, the
  **expiry date**, and a status badge — ready to send as it is.
- **Export:** **Excel** and **PDF** buttons export the filtered list — useful for reviewing pending quotations monthly.

---

## Common errors and fixes

| Message / symptom | Cause | Fix |
|---|---|---|
| "Cannot delete accepted quotation" | Deleting an accepted or converted quotation | It is a reference document — keep it archived |
| "Could not reserve quotation for conversion" | The quotation is already converted or rejected | Check its status — one quotation, one invoice |
| The quotation does not appear in the customer list | The customer is inactive, or a status filter is active | Activate the customer or adjust the filter |
| The price on the invoice differed from the quotation | Were the line prices edited after conversion? No — prices are inherited as saved | Review the invoice lines before posting |
| The sent quotation expired | It passed the expiry date without acceptance | Create a new quotation with updated prices |
| The convert button does not appear | You do not hold `sales.create` | Request the permission from the system administrator |

---

## Tips

- **Always set an expiry date** — it protects you from honoring stale prices after the market moves.
- **Use the notes to document delivery and payment terms** — they carry over to the invoice with their context.
- **Review the "sent" filter weekly.** A quotation with no reply is a follow-up opportunity, not an archived document.
- **Convert an accepted quotation immediately** — delay risks a price change or a stock-out.
- **Print the quotation with the company logo.** A formal document raises customer confidence before negotiation starts.

---

<CardGroup cols={2}>
  <Card title="Sales invoices" icon="receipt" href="/en/08-sales/02-invoices">
    The document where the sale actually happens and the goods move.
  </Card>
  <Card title="Customers" icon="users" href="/en/08-sales/01-customers">
    The customer file chosen in the quotation and inherited by the invoice.
  </Card>
  <Card title="Products" icon="box" href="/en/07-inventory/01-products">
    The units and unit-specific prices the line's unit picker pulls in.
  </Card>
  <Card title="Document sequences" icon="list-check" href="/en/04-settings/04-document-sequences">
    The `QOT-` prefix and the yearly reset rules.
  </Card>
</CardGroup>

---
title: "Purchases and Suppliers"
sidebarTitle: "Purchases"
description: "The full purchase cycle: suppliers, purchase orders, purchase invoices, and returns — with accurate accounts payable."
slug: "en/09-purchases/index"
group: "Purchases & Suppliers"
language: "en"
created: 2026-09-12
version: "0.36.18"
author: "Ahmed Almaghz"
---

# Purchases and Suppliers

<Info>
**The purchases module closes the cycle from the other side.** Sales bring in revenue, and purchases bring in
cost and stock. Every posted purchase invoice increases inventory and creates an obligation to the supplier —
and that obligation is what makes the balance sheet correct.
</Info>

![Purchases hub with live counters](../assets/purchases/hub.png)

- **Access:** Sidebar ← Purchases (`/purchases`)
- **Permissions:** `purchases.view` to view, `purchases.create` to add, `purchases.edit` to edit, `purchases.delete` to delete

---

## The purchase cycle in four steps

```mermaid
flowchart LR
    A[Purchase order — Order] --> B[Purchase invoice — Invoice]
    B --> C[Stock receipt — Stock In]
    B --> D[Accounts payable — Payable]
    D --> E[Settlement — Payment]
    B -.Return.-> F[Purchase return — Return]
```

| Stage | Document | Accounting effect |
|---|---|---|
| **1. Order** | Purchase order (`PO-`) | No effect — a contractual document only |
| **2. Invoice** | Purchase invoice (`PUR-`) | Inventory (debit) / suppliers (credit) + input VAT |
| **3. Receipt** | Automatic with posting | Quantity increase in the specified warehouse |
| **4. Settlement** | Payment voucher | Suppliers (debit) / cash or bank (credit) |

<Warning>
**A purchase order moves neither stock nor payables.** If a user wants to see a financial or stock effect, the
invoice is the only document that produces one. Do not confuse "ordered" with "bought".
</Warning>

---

## Module pages

<CardGroup cols={2}>
  <Card title="Suppliers" icon="truck" href="/en/09-purchases/01-suppliers">
    The supplier register, opening credit balance, statement of account, and accounts payable aging.
  </Card>
  <Card title="Invoices and purchase orders" icon="file-invoice" href="/en/09-purchases/02-invoices-orders">
    Raise a purchase order then convert it to an invoice, with VAT and cost.
  </Card>
  <Card title="Purchase returns" icon="arrows-rotate" href="/en/09-purchases/03-purchase-returns">
    Return goods to a supplier, deducting stock and reducing the liability.
  </Card>
  <Card title="Payables aging" icon="chart-line" href="/en/14-reports/index">
    The report distributing outstanding amounts into 30/60/90-day buckets.
  </Card>
</CardGroup>

---

## Related reports

| Report | What it answers |
|---|---|
| **Supplier statement** | What are the movements and current balance of this supplier? |
| **Detailed purchases** | What did we buy, from whom, and at what cost during the period? |
| **AP aging** | How much we owe, and when it falls due? |

---

## Key rules

<AccordionGroup>
  <Accordion title="Posting is what moves everything" icon="circle-check">
    Drafts change neither stock nor payables. The real effect begins at posting, and ends with an unpost
    (if allowed) or a return.
  </Accordion>

  <Accordion title="A posted invoice is never deleted" icon="lock">
    Deletion is forbidden after posting. The correct route: a **purchase return** that reverses the effect in
    full, or unposting followed by deletion if both the permission and the accounting period allow it.
  </Accordion>

  <Accordion title="VAT at the header level only" icon="percent">
    Starting with version v0.36.8, line-level discounts and VAT were removed — VAT and discount are computed at
    the invoice header level, which makes tax reconciliation more accurate.
  </Accordion>

  <Accordion title="The paper reference field" icon="tag">
    Use the `reference` field to record the supplier's paper invoice number. This is what makes reconciliation
    against their documents possible during an audit, and it is entirely separate from the internal document number.
  </Accordion>

  <Accordion title="Cost is fixed at posting" icon="coins">
    The purchase price is used to compute inventory cost according to the configured valuation method
    (weighted average / FIFO / standard). A later price change does not reprice what came before.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Inventory" icon="warehouse" href="/en/07-inventory/index">
    How what you bought enters the warehouse and is valued.
  </Card>
  <Card title="VAT" icon="percent" href="/en/04-settings/03-vat">
    VAT calculation and the default rate for invoices.
  </Card>
</CardGroup>

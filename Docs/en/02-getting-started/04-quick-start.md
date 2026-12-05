---
title: "Your First Complete Business Cycle"
sidebarTitle: "Your First Business Cycle"
description: "From a sales invoice to a financial statement in seven steps — with real numbers and a balanced entry."
slug: "en/02-getting-started/04-quick-start"
group: "Start Here"
language: "en"
created: 2026-09-13
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Your First Complete Business Cycle

<Info>
One cycle proves to you how the system thinks. Follow it in order with small numbers and you will understand **every**
later business cycle — because the same logic applies to purchases, manufacturing, and returns.
</Info>

## The scenario

A retail business. We bought 20 units for 8,000 YER and sold 5 units for 15,000 YER with 15% tax.

```mermaid
flowchart LR
    A["1 Purchase — 20 units"] --> B["2 Stock — 20"]
    B --> C["3 Sales invoice — 5 units"]
    C --> D["4 Post"]
    D --> E["5 Balanced entry"]
    E --> F["6 Stock 15"]
    E --> G["7 Financial statements"]
    style D fill:#d1fae5,stroke:#0b7a5e,color:#064e3b
```

---

<Steps>
  <Step title="Add the product">
    **Sidebar ← Inventory ← Products ← New product**

    | Field | Value |
    |---|---|
    | Name | Orange juice |
    | Code | `PRD-001` |
    | Base unit | Piece |
    | Purchase price | 400 |
    | Sale price | 3,000 |
    | Reorder threshold | 5 |

    Save. The product now exists but **has no balance**.
  </Step>

  <Step title="Bring in stock with a purchase invoice">
    **Sidebar ← Purchases ← Purchase invoices ← New invoice**

    - Supplier: any supplier, or create one
    - Item: orange juice × **20** at **400**
    - Total: 8,000 YER

    Save, then press **Post**.

    <Note>
    Posting created two things together in one atomic transaction: a **journal entry** (debit inventory 8,000 /
    credit payables 8,000) and a **stock movement** that raised the balance to 20.
    </Note>
  </Step>

  <Step title="Sell with a sales invoice">
    **Sidebar ← Sales ← Sales invoices ← New invoice**

    | Field | Value |
    |---|---|
    | Customer | Any customer, or create one |
    | Item | Orange juice × **5** |
    | Price | 3,000 |
    | Subtotal | 15,000 |
    | Tax (15%) | 2,250 |
    | **Total** | **17,250** |

    Save. Note the invoice is now a **draft** with a grey badge — no accounting effect yet.
  </Step>

  <Step title="Post the invoice">
    Press **Post**. The badge turns to **Posted** in green.

    <Warning>
    After posting you cannot edit the amounts. Corrections are made with a **return** or a **reversing document** —
    this is what keeps the books sound.
    </Warning>
  </Step>

  <Step title="Open the entry that was created">
    **Sidebar ← Accounting ← Journal entries** — you will find the entry the invoice created:

    | Account | Debit | Credit |
    |---|---:|---:|
    | Receivables | 17,250 | |
    | Sales revenue | | 15,000 |
    | Tax payable | | 2,250 |
    | **Total** | **17,250** | **17,250** |

    Posting also created a **cost of sales** entry automatically: debit cost of sales 2,000
    (5 × 400) / credit inventory 2,000.

    ![Journal entries](../assets/accounting/journal-entries.png)
  </Step>

  <Step title="Check the stock">
    **Sidebar ← Inventory ← Stock** — the orange juice balance is now **15** pieces.

    ![Stock screen](../assets/inventory/stock.png)
  </Step>

  <Step title="Read the financial statements">
    <Tabs>
      <Tab title="Income statement">
        **Accounting ← Income statement**

        | Line | Amount |
        |---|---:|
        | Revenue | 15,000 |
        | Cost of sales | (2,000) |
        | **Gross profit** | **13,000** |

        ![Income statement](../assets/accounting/income-statement.png)
      </Tab>
      <Tab title="Trial balance">
        **Accounting ← Trial balance** — both sides must match exactly.
        ![Trial balance](../assets/accounting/trial-balance.png)
      </Tab>
      <Tab title="Balance sheet">
        **Accounting ← Balance sheet**
        ![Balance sheet](../assets/accounting/balance-sheet.png)
      </Tab>
    </Tabs>
  </Step>
</Steps>

---

## What you learned in this cycle

| Principle | The direct experience |
|---|---|
| **Drafts are safe** | You edited the invoice before posting without worry |
| **Posting is atomic** | The entry and the stock either both happened or neither did |
| **Cost is automatic** | You did not compute cost of sales — the system took it from the product cost |
| **Statements are derived** | You entered no figure in any statement — all of it comes from posted entries |
| **Balance is preserved** | The trial balance matched without intervention |

---

## Natural next steps

<CardGroup cols={3}>
  <Card title="Collect from the customer" icon="hand-coins" href="/en/06-accounting/03-vouchers">
    Create a receipt voucher that clears the customer balance and brings in the cash.
  </Card>
  <Card title="Review the account statement" icon="file-text" href="/en/14-reports/02-reports-hub">
    The customer statement shows the invoice and the voucher together.
  </Card>
  <Card title="Try point of sale" icon="scan-barcode" href="/en/10-pos/01-terminal">
    The same cycle, full screen and at cashier speed.
  </Card>
</CardGroup>

---

## Mistakes beginners make

<AccordionGroup>
  <Accordion title="I forgot to post — the numbers do not appear in reports">
    The most common cause. Financial statements show **posted entries only**. Open the document and press Post.
  </Accordion>
  <Accordion title="I created a sales invoice with insufficient stock">
    The system prevents selling what you do not have (unless the product is not stock-tracked).
    Bring the balance in first with a purchase invoice or an opening adjustment.
  </Accordion>
  <Accordion title="The profit looks illogical">
    Check the **product cost**. If it is zero, cost of sales is zero and profit is overstated.
    Fix the product cost before the next invoices.
  </Accordion>
  <Accordion title="Tax was not calculated">
    Check **Settings ← Value added tax**: the rate and the jurisdiction. Yemen is zero-rated
    by nature — if you are there, there is genuinely no tax.
  </Accordion>
</AccordionGroup>

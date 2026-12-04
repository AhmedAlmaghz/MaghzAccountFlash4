---
title: "Solved Training Examples — Ten Complete Cycles"
sidebarTitle: "Solved Training Examples"
description: "Ten model companies from different sectors, each a complete cycle from opening balance to closing entry, with balanced entries and statements you can match line by line."
slug: "en/Examples/index"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Solved Training Examples — Ten Complete Cycles

<Info>
This collection is **matching exercises**, not walkthroughs: you create a company, enter the transactions, then compare your result with the solution.
The value is not in the numbers themselves but in knowing — when a figure differs — **which step** produced the difference.
Every example ends with a balanced closing entry and an explicit, checkable result.
</Info>

## Why an example and not an explanation?

An explanation teaches you where the buttons are; an example teaches you how things connect: a posted document moves the entry, the stock, and the receivable in the same instant.
Enter the example yourself and come out with a different trial balance, and you find the error where it happened instead of a month later in a tax return.

```mermaid
flowchart LR
    A["Company card, currency, tax jurisdiction"] --> B["Master data"]
    B --> C["Balanced opening balance"]
    C --> D["Dated documents as drafts"]
    D --> E{"Post the document"}
    E --> F["Journal entry"]
    E --> G["Stock and receivable movement"]
    F --> H["Trial balance"]
    G --> H
    H --> I{"Difference zero?"}
    I -->|"No"| J["Return to the entry step"]
    J --> D
    I -->|"Yes"| K["Closing statements, then entry CLS"]
```

## How to use it

<Steps>
  <Step title="Create a matching company">
    The same currency, tax jurisdiction, and valuation method named at the top of each example. Changing one changes the result and breaks the comparison.
  </Step>
  <Step title="Enter the master data">
    Cash boxes, customers, suppliers, employees, products, and warehouses in the order given on each page.
  </Step>
  <Step title="Enter the opening balance">
    One balanced opening entry before any movement. Without it every report appears short.
  </Step>
  <Step title="Enter transactions as drafts, then post them">
    One at a time in date order, and review each document's entry before moving to the next.
  </Step>
  <Step title="Produce the statements and compare">
    Trial balance, income statement, balance sheet — and compare line by line with the solution.
  </Step>
  <Step title="Read the error section">
    Every example closes with "what can go wrong?" — that section is the most important part of the page.
  </Step>
</Steps>

<Tip>
Every entry in the collection balances, `debit = credit` in every trial balance, and the balance sheet equation reaches zero in every example.
If your difference does not reach zero, you have an entry error, not an error in the example.
</Tip>

## Coverage map

| Element | Examples |
|---|---|
| Cash boxes and a transfer between two boxes | All, with the transfer in 02 and 07 |
| Customers, suppliers, and settlements | All, with a converted customer in 03, 05, and 10 |
| Employees, advances, and custody | 01, 03, 05, 07, 09, 10 |
| Products, units, barcodes, and warehouses | 01, 02, 03, 04, 06, 07, 08, 10 |
| Bill of materials and work orders | 04 |
| Sales and purchase returns | 01, 02, 03, 04, 06, 10 |
| Payroll runs, salaries, and provisions | 05, 09 |
| Fixed assets and depreciation | 01, 08 |
| POS shifts and drawer variances | 07 |
| Foreign currencies and revaluation | 02 |
| VAT and the tax return | 03 |
| Services with no stock | 05, 08, 09 |
| Closing entry `CLS` | All |

## Index

| # | Example | Company | Skill tested |
|---|---|---|---|
| 01 | [Retail store](/en/Examples/01-retail-store) | Al-Amana Store (YE) | The core trading cycle, atomic posting, balance sheet balance |
| 02 | [Import and FX](/en/Examples/02-import-fx) | Al-Ofok Import (USD) | Booking at the invoice rate, exchange differences, revaluation |
| 03 | [Saudi VAT](/en/Examples/03-saudi-vat) | Riyadh Trading (SA 15%) | Separating input from output tax, a return with a refundable balance |
| 04 | [Manufacturing](/en/Examples/04-manufacturing) | Al-Noor Juice Factory | Work orders, WIP, labour capitalization, closing the order |
| 05 | [Services and payroll](/en/Examples/05-services-payroll) | Afaq Consulting | Gross and net entries, end-of-service and leave provisions |
| 06 | [Pharmacy FIFO](/en/Examples/06-pharmacy-fifo) | Al-Shifa Pharmacy | Cost layers, return at the frozen cost, shrinkage |
| 07 | [Cafe POS](/en/Examples/07-cafe-pos) | Al-Diwan Cafe | Shifts, credit outside the drawer, drawer variance |
| 08 | [Contracting and assets](/en/Examples/08-contracting-assets) | Modern Construction | Mandatory capitalization, two months of depreciation, credit contra account |
| 09 | [School and payroll](/en/Examples/09-school-payroll) | Al-Mustaqbal Schools | Net settlement, partial end-of-service payment |
| 10 | [Wholesale and credit](/en/Examples/10-wholesale-aging) | Al-Nokhba Distributor | Discount allowed, aging that matches the balance |

## The four rules behind every example

1. **Posting is what moves.** A draft creates no entry and deducts no stock.
2. **`debit = credit` always.** A trial balance whose sides differ means a missing or flipped line.
3. **Stock in the base unit.** A carton is converted with the conversion factor frozen on the document before cost is computed.
4. **Closing zeroes income, not assets.** After `CLS` the assets, liabilities, and equity remain, and revenue and expenses go to zero.

<Warning>
Do not enter more than one example in the same company. Each example assumes a clean company with its own balances; mixing them produces figures that match no solution and makes the source of the difference impossible to trace.
</Warning>

## What can go wrong?

<AccordionGroup>
  <Accordion title="The trial balance does not balance after the first document" icon="list-check">
    Check both sides of the entry in the document itself before moving on. An unbalanced entry surfaces later as a
    difference in the trial balance and is hard to trace after ten transactions. Start from the last document you posted.
  </Accordion>

  <Accordion title="Reports appear short from the start" icon="floppy-disk">
    The opening balance was not entered, or was entered as a draft without posting. The opening entry must be
    posted before any movement, otherwise every balance looks short by the opening amount.
  </Accordion>

  <Accordion title="Stock does not change after the invoice" icon="box">
    The invoice is a draft. A draft creates no entry and deducts no stock; posting moves both in one instant.
    Check the document status first.
  </Accordion>

  <Accordion title="The quantity came out with unreasonable figures" icon="columns">
    You entered the quantity in the purchase unit rather than the base unit. Stock is always stored in the base unit,
    and a carton is converted with the conversion factor frozen on the document before cost is computed.
  </Accordion>
</AccordionGroup>

<CardGroup cols={2}>
  <Card title="Example 01 — Retail store" icon="tag" href="/en/Examples/01-retail-store">
    Start here if this is your first time: a complete buy and sell cycle with no foreign currency and no tax.
  </Card>
  <Card title="Example 03 — Saudi VAT" icon="percent" href="/en/Examples/03-saudi-vat">
    A correct tax return step by step, and why it ends with a refundable balance rather than a payment.
  </Card>
  <Card title="Chart of accounts" icon="sitemap" href="/en/06-accounting/01-chart-of-accounts">
    The accounts used across every example — review them before you start.
  </Card>
</CardGroup>

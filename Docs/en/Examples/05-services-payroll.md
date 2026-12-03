---
title: "Example 05 — Afaq Consulting (services, payroll, and provisions)"
sidebarTitle: "Example 05"
description: "A service company with no stock: service invoices, an engineer's advance, a payroll run at gross and net, remitting deductions, and end-of-service and leave provisions — with a profit of 670,000 YER."
slug: "en/Examples/05-services-payroll"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.17"
author: "Ahmed Almaghz"
---

# Example 05 — Afaq Consulting (services, payroll, and provisions)

![The payroll run screen](../assets/hr/payroll.png)

<Info>
A service company has no stock and no cost of sales: revenue is pure, matched by the staff effort in the form of salaries.
The example tests two precise skills: recording the payroll run **at gross, not net**, and turning advances and provisions
into **liabilities and assets**, not paid expenses.
</Info>

| Item | Value |
|---|---|
| Base currency | YER |
| Tax jurisdiction | `YE` |

---

## Transaction chain

```mermaid
flowchart LR
    A["Service invoice 1,500,000"] --> B["11201 Accounts receivable"]
    B --> C["Collection 1,000,000"]
    D["Payroll run: gross 600,000"] --> E["52101 Expense 600,000"]
    E --> F["21501 Net 540,000"]
    E --> G["21502 Deductions 60,000"]
    F --> H["Settlement 540,000"]
    G --> I["Remittance 60,000"]
    J["EOS accrual 80,000"] --> K["21503 Liability"]
    L["Leave provision 30,000"] --> M["21504 Liability"]
```

## Master data

| Element | Detail |
|---|---|
| Cash box | `CB-MAIN` → `11101` |
| Customer | Business Group — a lead converted to a customer |
| Employees | Eng. Sami (engineer, advance 100,000), Ms. Lina (consultant) |
| Service items | Management consulting (hour), training course (trainee) — both on `41102` |

<Note>
Service items are defined as products of type "service": no warehouse and no stock tracking. Their invoice therefore creates
a revenue entry only, with no cost-of-sales line — the essential difference from a goods invoice.
</Note>

## Opening balance (01-01)

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 2,000,000 | |
| Capital `31101` | | 2,000,000 |

## Dated transactions

| Date | Document | Transaction | Amount (YER) |
|---|---|---|---:|
| 01-05 | Sales invoice | Services on credit (consulting + training) | 1,500,000 |
| 01-12 | Receipt voucher | Partial collection, linked | 1,000,000 |
| 01-15 | Employee advance | Advance to the engineer | 100,000 |
| 01-25 | Payroll run | Gross 600,000, deductions 60,000, net 540,000 | — |
| 01-26 | Payment voucher | Net salaries paid | 540,000 |
| 01-27 | Payment voucher | Deductions remitted | 60,000 |
| 01-28 | Payment voucher | Rent in cash | 120,000 |
| 01-29 | End of service | Accrual recognized | 80,000 |
| 01-31 | Provision | Leave provision (adjustment) | 30,000 |

## Entry path

<Steps>
  <Step title="Define service items as service products">
    No warehouse and no stock tracking, priced by the hour or by the trainee. This is what prevents a cost-of-sales line from appearing.
  </Step>
  <Step title="Post the service invoice">
    1,500,000 to `11201` as a debit and `41102` as a credit — one entry with no matching cost entry.
  </Step>
  <Step title="Record the collection and the advance">
    The collection lowers the receivable, and the 100,000 advance goes to `11202` as an asset, not an expense.
  </Step>
  <Step title="Create the payroll run and approve it">
    Gross 600,000 to `52101`, net 540,000 to `21501`, and deductions 60,000 to `21502`.
  </Step>
  <Step title="Pay the net and remit the deductions">
    Two separate entries from the cash box; zeroing `21501` and `21502` is the proof the payroll run is complete.
  </Step>
  <Step title="Recognize end of service and the provision">
    80,000 to `21503` and 30,000 to `21504`, each a liability rather than a paid expense.
  </Step>
</Steps>

---

## Posted entries

| Ref | Description | Debit | Credit |
|---|---|---:|---:|
| OPEN | Opening | 2,000,000 | 2,000,000 |
| S-01 | Services: `11201` / `41102` | 1,500,000 | 1,500,000 |
| R-01 | Collection: `11101` / `11201` | 1,000,000 | 1,000,000 |
| AD-01 | Advance: `11202` / `11101` | 100,000 | 100,000 |
| PY-01 | Payroll: `52101` 600,000 / `21501` 540,000 + `21502` 60,000 | 600,000 | 600,000 |
| PY-02 | Net settlement: `21501` / `11101` | 540,000 | 540,000 |
| TX-01 | Deductions remitted: `21502` / `11101` | 60,000 | 60,000 |
| X-01 | Rent: `52201` / `11101` | 120,000 | 120,000 |
| EOS-01 | Accrual: `52501` / `21503` | 80,000 | 80,000 |
| LV-01 | Leave provision: `52101` 30,000 / `21504` | 30,000 | 30,000 |

<Warning>
`PY-01` is the trap: the expense is **600,000, not 540,000**. Recording net as the expense hides 60,000 of deductions,
makes the payroll statement unexplainable, and leaves `21502` at zero while the deductions have not been remitted.
</Warning>

### The payroll run in three lines

| Line | Account | Debit | Credit | Meaning |
|---|---|---:|---:|---|
| 1 | `52101` Payroll expense | 600,000 | | The full cost to the company |
| 2 | `21501` Salaries payable | | 540,000 | What the employee is owed |
| 3 | `21502` Deductions payable | | 60,000 | What is remitted to the authorities |

---

## Trial balance

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` (2,000,000 + 1,000,000 − 100,000 − 540,000 − 60,000 − 120,000) | 2,180,000 | |
| Customers `11201` (1,500,000 − 1,000,000) | 500,000 | |
| Employee advances `11202` | 100,000 | |
| End-of-service payable `21503` | | 80,000 |
| Leave provision `21504` | | 30,000 |
| Capital `31101` | | 2,000,000 |
| Services `41102` | | 1,500,000 |
| Salaries `52101` (600,000 + 30,000) | 630,000 | |
| Rent `52201` | 120,000 | |
| End-of-service expense `52501` | 80,000 | |
| **Total** | **3,610,000** | **3,610,000** |

`21501` and `21502` are absent because they are zero after settlement and remittance — any balance in either means a missing step.

## Income statement

| Item | Amount (YER) |
|---|---:|
| Service revenue | 1,500,000 |
| Salaries (600,000 + 30,000 provision) | (630,000) |
| Rent | (120,000) |
| End of service | (80,000) |
| **Net profit** | **670,000** |

## Balance sheet

| Item | Amount (YER) |
|---|---:|
| Cash 2,180,000 + customers 500,000 + advances 100,000 | 2,780,000 |
| End of service 80,000 + leave provision 30,000 | (110,000) |
| Capital 2,000,000 + profit 670,000 | (2,670,000) |
| **Difference** | **0** |

## Cash flow

| Item | Amount (YER) |
|---|---:|
| Opening balance | 2,000,000 |
| Receipts | 1,000,000 |
| Payments (advance 100,000 + salaries 540,000 + deductions 60,000 + rent 120,000) | (820,000) |
| **Closing balance** | **2,180,000** |

---

## Closing entry `CLS-2026`

| Account | Debit | Credit |
|---|---:|---:|
| Services `41102` | 1,500,000 | |
| Salaries `52101` | | 630,000 |
| Rent `52201` | | 120,000 |
| End of service `52501` | | 80,000 |
| Retained earnings `32101` | | 670,000 |
| **Total** | **1,500,000** | **1,500,000** |

**Result:** after the close the trial balance is 2,780,000. The two assets (advances 100,000 and customers 500,000)
and the two liabilities (80,000 + 30,000) remain — all real balances, not expenses.

---

## What can go wrong?

<AccordionGroup>
  <Accordion title="21501 or 21502 still carries a balance" icon="users">
    The payroll run was not fully settled: either the net was not paid, or the deductions were not remitted. Both accounts are
    temporary and must zero after both steps; a remaining balance is a real liability not yet discharged.
  </Accordion>

  <Accordion title="The advance appeared as an expense" icon="coins">
    The 100,000 advance is an asset in `11202` recovered from salary later. Recording it as an expense inflates expenses
    and hides the company's claim on the employee.
  </Accordion>

  <Accordion title="Profit showed 700,000 instead of 670,000" icon="calculator">
    You omitted the 30,000 leave provision. A provision is an expense recognized regardless of when the leave is taken,
    and the matching liability stays in `21504`.
  </Accordion>

  <Accordion title="The most common error: paying gross in cash" icon="triangle-exclamation">
    Paying 600,000 instead of the net 540,000 pays the employee money not owed and leaves the deductions unremitted.
    The cash box falls by the gross, and neither liability is settled.
  </Accordion>

  <Accordion title="Revenue appeared under the converted customer's name" icon="receipt">
    Converting a lead to a customer creates no revenue and no receivable. Revenue is recognized only by a posted invoice;
    any balance under that name means a phantom invoice that must be deleted.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Payroll and end of service" icon="users" href="/en/12-hr/02-payroll-eos">
    The three payroll stages, entitlement calculation, and partial settlement.
  </Card>
  <Card title="Sales invoices" icon="receipt" href="/en/08-sales/02-invoices">
    How a service invoice differs from a goods invoice in its entry and its cost.
  </Card>
  <Card title="Example 09 — School and payroll" icon="calculator" href="/en/Examples/09-school-payroll">
    A larger payroll run with partial end-of-service settlement and multiple liabilities.
  </Card>
</CardGroup>

---
title: "Example 09 — Al-Mustaqbal Schools (payroll, end of service, and purchases)"
sidebarTitle: "Example 09"
description: "A large payroll run with gross 1,200,000 and deductions 120,000, a teacher's advance, an end-of-service entitlement settled partially, a leave provision, and stationery bought on credit — with a profit of 1,350,000 YER."
slug: "en/Examples/09-school-payroll"
group: "Solved Training Examples"
language: "en"
created: 2026-09-21
version: "0.36.18"
author: "Ahmed Almaghz"
---

# Example 09 — Al-Mustaqbal Schools (payroll, end of service, and purchases)

![Recognizing the end-of-service entitlement](../assets/hr/end-of-service.png)

<Info>
The largest payroll run in the collection, with the longest chain of liabilities: an end-of-service entitlement of 150,000 from which
100,000 is paid, leaving 50,000 as a credit. The example tests that you distinguish **the liability that arises** from **the liability
that is settled**, and that a partial payment does not zero the account.
</Info>

| Item | Value |
|---|---|
| Base currency | YER |
| Tax jurisdiction | `YE` |
| Payroll cycle | Monthly, one run |

---

## Liability chain

```mermaid
flowchart LR
    A["Tuition fees in cash 3,000,000"] --> B["11101 Cash"]
    C["Payroll run 1,200,000"] --> D["52101 Expense 1,200,000"]
    D --> E["21501 Net 1,080,000"]
    D --> F["21502 Deductions 120,000"]
    E --> G["Settlement 1,080,000"]
    F --> H["Remittance 120,000"]
    I["EOS accrual 150,000"] --> J["21503 Liability"]
    J --> K["Payment 100,000"]
    K --> L["Remaining 50,000"]
    M["Leave provision 40,000"] --> N["21504 Liability"]
```

## Master data

| Element | Detail |
|---|---|
| Cash box | `CB-SCHOOL` → `11101` |
| Customers | Parents (cash) |
| Supplier | Stationery supplier (credit) |
| Employees | Mr. Saeed (teacher, advance 80,000), Ms. Fatima (accountant), Uncle Hamid (guard) |
| Service items | Tuition fees, transport fees — on `41102` |

## Opening balance (01-01)

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` | 5,000,000 | |
| Capital `31101` | | 5,000,000 |

## Dated transactions

| Date | Document | Transaction | Amount (YER) |
|---|---|---|---:|
| 01-05 | Sales invoice | Tuition fees in cash | 3,000,000 |
| 01-10 | Employee advance | Advance to the teacher | 80,000 |
| 01-25 | Payroll run | Gross 1,200,000, deductions 120,000, net 1,080,000 | — |
| 01-26 | Payment voucher | Net salaries paid | 1,080,000 |
| 01-27 | Payment voucher | Deductions remitted | 120,000 |
| 01-28 | End of service | Entitlement recognized | 150,000 |
| 01-29 | Payment voucher | Partial end-of-service payment | 100,000 |
| 01-30 | Provision | Leave provision | 40,000 |
| 02-02 | Purchase invoice | Stationery on credit `52301` | 60,000 |
| 02-05 | Payment voucher | Stationery supplier payment | 60,000 |
| 02-08 | Payment voucher | Rent in cash | 200,000 |

## Entry path

<Steps>
  <Step title="Define the fee items">
    Tuition and transport fees as service products on `41102`, then post the cash fee collection.
  </Step>
  <Step title="Record the teacher's advance">
    80,000 to `11202` as an asset, not a salary deduction and not an expense.
  </Step>
  <Step title="Create the payroll run and approve it">
    1,200,000 to `52101`, net 1,080,000 to `21501`, and deductions 120,000 to `21502`.
  </Step>
  <Step title="Pay and remit">
    Two separate entries; any remaining balance in `21501` or `21502` means a missing step.
  </Step>
  <Step title="Recognize end of service and pay part of it">
    150,000 as a liability, then 100,000 as a payment — 50,000 stays as a credit in `21503`, and that is correct.
  </Step>
  <Step title="Add the provision and the purchase">
    40,000 leave provision, and stationery on credit of 60,000 paid in full, then `CLS-2026`.
  </Step>
</Steps>

---

## Posted entries

| Ref | Description | Debit | Credit |
|---|---|---:|---:|
| OPEN | Opening | 5,000,000 | 5,000,000 |
| S-01 | Fees: `11101` / `41102` | 3,000,000 | 3,000,000 |
| AD-01 | Advance: `11202` / `11101` | 80,000 | 80,000 |
| PY-01 | Payroll: `52101` 1,200,000 / `21501` 1,080,000 + `21502` 120,000 | 1,200,000 | 1,200,000 |
| PY-02 | Net settlement: `21501` / `11101` | 1,080,000 | 1,080,000 |
| TX-01 | Deductions remitted: `21502` / `11101` | 120,000 | 120,000 |
| EOS-01 | Entitlement: `52501` / `21503` | 150,000 | 150,000 |
| EOS-02 | Partial payment: `21503` / `11101` | 100,000 | 100,000 |
| LV-01 | Provision: `52101` 40,000 / `21504` | 40,000 | 40,000 |
| P-01 | Stationery: `52301` / `21101` | 60,000 | 60,000 |
| V-01 | Supplier payment: `21101` / `11101` | 60,000 | 60,000 |
| X-01 | Rent: `52201` / `11101` | 200,000 | 200,000 |

<Note>
`EOS-01` creates the liability (150,000), and `EOS-02` settles part of it (100,000). The result is 50,000 as a credit
remaining in `21503` — and that is correct. Zeroing it would claim a full payment that did not happen and would break accrual.
</Note>

### Liability movement

| Account | Arises | Settled | Balance |
|---|---:|---:|---:|
| `21501` Salaries payable | 1,080,000 | 1,080,000 | 0 |
| `21502` Deductions payable | 120,000 | 120,000 | 0 |
| `21503` End of service | 150,000 | 100,000 | 50,000 |
| `21504` Leave provision | 40,000 | — | 40,000 |

---

## Trial balance

| Account | Debit | Credit |
|---|---:|---:|
| Cash `11101` (5,000,000 + 3,000,000 − 80,000 − 1,080,000 − 120,000 − 100,000 − 60,000 − 200,000) | 6,360,000 | |
| Employee advances `11202` | 80,000 | |
| End-of-service payable `21503` (150,000 − 100,000) | | 50,000 |
| Leave provision `21504` | | 40,000 |
| Capital `31101` | | 5,000,000 |
| Services `41102` | | 3,000,000 |
| Salaries `52101` (1,200,000 + 40,000) | 1,240,000 | |
| Rent `52201` | 200,000 | |
| Miscellaneous (stationery) `52301` | 60,000 | |
| End-of-service expense `52501` | 150,000 | |
| **Total** | **8,090,000** | **8,090,000** |

`21501`, `21502`, and the supplier are zero after settlement and remittance — any balance in them means a missing step.

## Income statement

| Item | Amount (YER) |
|---|---:|
| Tuition fees | 3,000,000 |
| Salaries (1,200,000 + 40,000 provision) | (1,240,000) |
| End of service | (150,000) |
| Rent 200,000 + stationery 60,000 | (260,000) |
| **Net profit** | **1,350,000** |

## Balance sheet

| Item | Amount (YER) |
|---|---:|
| Cash 6,360,000 + advances 80,000 | 6,440,000 |
| End of service 50,000 + provision 40,000 | (90,000) |
| Capital 5,000,000 + profit 1,350,000 | (6,350,000) |
| **Difference** | **0** |

## Cash flow

| Item | Amount (YER) |
|---|---:|
| Opening balance | 5,000,000 |
| Receipts | 3,000,000 |
| Payments (advance 80,000 + salaries 1,080,000 + deductions 120,000 + end of service 100,000 + supplier 60,000 + rent 200,000) | (1,640,000) |
| **Closing balance** | **6,360,000** |

---

## Closing entry `CLS-2026`

| Account | Debit | Credit |
|---|---:|---:|
| Services `41102` | 3,000,000 | |
| Salaries `52101` | | 1,240,000 |
| Rent `52201` | | 200,000 |
| Miscellaneous `52301` | | 60,000 |
| End of service `52501` | | 150,000 |
| Retained earnings `32101` | | 1,350,000 |
| **Total** | **3,000,000** | **3,000,000** |

**Result:** after the close the trial balance is 6,440,000. Cash and advances (assets) remain, with the two liabilities
50,000 + 40,000 — all real balances, not expenses.

---

## Error-spotting exercise

<Tip>
Change the cash balance in your copy to 6,460,000 (100,000 higher). A difference of 100,000 appears in the balance sheet at once,
with no manual hunting — that is the practical value of the equation. Return the figure to 6,360,000, confirm the difference is zero
again, then review the remaining 50,000 liability in `21503`.
</Tip>

## What can go wrong?

<AccordionGroup>
  <Accordion title="21503 showed zero" icon="users">
    You zeroed the whole liability although the payment was partial. 150,000 entitlement − 100,000 payment =
    50,000 still a credit, a liability on the school until it is actually paid.
  </Accordion>

  <Accordion title="Cash is inflated and the balance is unexplained" icon="coins">
    The end-of-service or supplier payment was made without a linked voucher, or without a matching liability entry. Every cash
    payment must extinguish a specific liability or deduct an advance.
  </Accordion>

  <Accordion title="The advance appeared as an expense" icon="receipt">
    The 80,000 advance is an asset in `11202`. Deducting it from salary without an advance entry to begin with hides the school's
    claim on the teacher and makes the expense lower than the truth.
  </Accordion>

  <Accordion title="The most common error: paying the gross" icon="triangle-exclamation">
    Paying 1,200,000 instead of the net 1,080,000 inflates payments by 120,000 and leaves `21502` unremitted
    even though the cash left. A payroll run is recorded at gross and paid at net.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="Payroll and end of service" icon="users" href="/en/12-hr/02-payroll-eos">
    Computing the entitlement, partial settlement, and provisions in the monthly run.
  </Card>
  <Card title="Example 05 — Services and payroll" icon="calculator" href="/en/Examples/05-services-payroll">
    The smaller version of the payroll run with similar provisions and a shorter cycle.
  </Card>
  <Card title="Payment vouchers" icon="file-invoice" href="/en/06-accounting/03-vouchers">
    Linking a voucher to a liability or an invoice and its effect on balances.
  </Card>
</CardGroup>

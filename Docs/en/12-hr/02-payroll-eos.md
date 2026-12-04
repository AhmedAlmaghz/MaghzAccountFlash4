---
title: "Payroll Runs and End of Service — User Guide"
sidebarTitle: "Payroll Runs and End of Service"
description: "A monthly payroll computed entirely on the server from employee records, components, and attendance, plus end-of-service benefits from a progressive formula settled through a cash box."
slug: "en/12-hr/02-payroll-eos"
group: "Human Resources"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Payroll Runs and End of Service — User Guide

<Info>
This file covers two financial operations in HR: the monthly **payroll run**, which computes every derived
figure itself and posts its entry, and **end of service**, a gratuity computed with a progressive formula
and settled through an approval and payment cycle.
</Info>

All calculations live in the **payroll engine** (`payrollEngine.ts`) — pure functions reused by the engine,
the runner, and the interface — while the server recomputes everything and ignores any derived figure the
client sends, which protects against tampering and fabrication.

- **Access:** Sidebar ← Employees ← Payroll / End of service
- **Permissions:** `hr.view` to view, `hr.create` to run, `hr.edit` to approve, `hr.delete` to delete

---

## Payroll runs

![Payroll runs screen](../assets/hr/payroll.png)

### Running payroll

1. **Access:** Employees ← Payroll ← "New run".
2. Choose the **month and year** — active employees are gathered with their salaries from their records, and their overtime is gathered from attendance.
3. **Automatic preview:** the engine computes every line immediately (there is no "save a draft with manual figures").
4. Adjust what is needed (a manual override per employee — see below), then save.
5. **Post** — the journal entry is created and the run is locked.

### The run lifecycle

| Status | Meaning | What you can do |
|---|---|---|
| **Draft** | Computed and previewed, not yet accounted for | Edit overrides, recompute, delete |
| **Posted** | The journal entry is posted | View and print only — no editing and no deleting |

### The payroll line formula

```
Net salary = base + allowances (earning components) − deductions (deduction/tax/insurance components) + overtime
```

![Payroll report — the run summary with gross, deductions, and net per employee](../assets/reports/payroll-report.png)

| Component | Calculation |
|---|---|
| Base | From the employee record (source of truth) |
| Allowances and deductions | From the **components defined in settings**: each has a code, a name, a type (earning / deduction / tax / insurance), and a calculation method of **a fixed amount or a percentage of base** |
| **Overtime** | Hourly rate = **base ÷ 30 ÷ standard hours**, then × overtime hours × a **1.5 multiplier** (`hr.overtimeRate`, configurable) |
| Gross | Base + allowances + overtime |

### Numeric example — overtime

An employee with a base of 150,000 YER, 8 standard hours, a 1.5 multiplier, who worked 10 overtime hours:

- Hourly rate = 150,000 ÷ 30 ÷ 8 = **625 YER**
- Overtime = 625 × 10 × 1.5 = **9,375 YER**

### Numeric example — a full line

| Item | Calculation | Value (YER) |
|---|---|---|
| Base | Employee record | 150,000 |
| Housing allowance | 20% of base | +30,000 |
| Transport allowance | Fixed amount | +10,000 |
| Overtime | 625 × 10 × 1.5 | +9,375 |
| Loan deduction | Fixed amount | −20,000 |
| Insurance | 5% of base | −7,500 |
| **Gross** | | **199,375** |
| **Net** | 199,375 − 27,500 | **171,875** |

### Manual override per employee

Before saving, you can, for each employee:

- **Replace a component value** (for example, a 25% housing allowance for this employee only).
- **Add allowances or deductions directly**, applied after the components.

<Note>
A strict rule: the engine **computes every derived figure itself and ignores what the client sends** — any
manual net or gross sent from the interface is not stored; it is always recomputed from base + components
+ overrides on the server.
</Note>

### Totals

The run's totals bar shows **gross, deductions, net, and total overtime hours** — these are the figures of
the entry at posting.

### The posting entry — numeric example

A run with gross 507,500, deductions 27,000, and net 480,500. Pressing "Post" executes **one atomic entry
with the status flip** (no entry without a flip, and no flip without an entry):

| Account | Debit (YER) | Credit (YER) |
|---|---|---|
| Salaries expense (gross) | 507,500 | |
| Salaries payable `21501` (net) | | 480,500 |
| Accrued deductions `21502` | | 27,000 |

The deductions line is **omitted when zero** (a run with no deductions has two lines only). A zero run
(gross or net of zero) is **rejected** — zeros are never posted.

### Leave provision (`21504`)

The accrued liability for unused annual leave is posted periodically as a true-up against `21504`:

| Case | Entry |
|---|---|
| Provision increase | Debit salaries expense / credit `21504` |
| Provision excess | Debit `21504` / credit salaries expense |

<Note>
**Why it matters:** without a provision, the liability appears suddenly when an employee is settled. The
provision spreads the cost over the periods it was earned — per IAS 19.
</Note>

### Components

Payroll components are defined in **settings**, not in the run: a code, a name, a type
(earning/deduction/tax/insurance), a method (fixed/percentage), and a default value. Editing a component
affects new runs only — posted runs are preserved with their figures.

---

## End of service

![End of service screen](../assets/hr/end-of-service.png)

### The end-of-service screen

- **Access:** Employees ← End of service.

### Creating an end-of-service record

| Field | Description |
|---|---|
| Employee | The hire date and base salary are read from it |
| Termination date | The last working day |
| **Reason** | **Resignation / termination / contract expiry / retirement** |
| Notes | Free description |

**Years of service and the gratuity are computed by the server** — any figure supplied by the user is
ignored. If the gratuity computes to zero, the record is rejected.

### Record lifecycle

| Status | Meaning | Effect |
|---|---|---|
| **Draft** | Computed, awaiting approval | Edit or delete, no entries |
| **Approved** | An entry is posted: debit end-of-service expense (`52501`) / credit end-of-service liability (`21503`) | Awaiting settlement |
| **Paid** | Settled in cash | Reconciled through a cash box only — no manual status payment |
| **Cancelled** | Cancelled | Final |

### The progressive gratuity formula

```
Gratuity = (first ≤5 years × first-years multiplier × monthly salary)
         + (years beyond 5 × beyond-5 multiplier × monthly salary)
```

![End of service — the settlement computed for a leaving employee](../assets/reports/end-of-service-report.png)

- Default multipliers are **0.5** for the first years and **1.0** beyond (`hr.eos.firstYearsMultiplier` / `hr.eos.beyondYearsMultiplier` — **configurable from HR policies** with no code change).
- Years of service are shown to **two decimal places** (using 365.25 days per year).
- The screen shows the **two parts separately**.

### Numeric example (from the system itself)

An employee who served **7 years** on a monthly salary of **100,000 YER**:

| Part | Calculation | Value (YER) |
|---|---|---|
| First 5 years | 5 × 0.5 × 100,000 | 250,000 |
| Beyond 5 years | 2 × 1.0 × 100,000 | 200,000 |
| **Total gratuity** | (5×0.5 + 2×1.0) × 100,000 | **450,000** |

### Settlement through a cash box

1. Approve the record (the expense and liability entry is posted).
2. Click "Pay" and choose the **cash box** — mandatory ("A cash box is required to settle the payment").
3. In one atomic transaction: the settlement entry posts (credit the cash box) and the record is stamped "Paid" with the payment date and the cash box.

---

## Important rules

- **No manual figures:** net salary, gratuity, and years of service are all engine outputs, and server-side recomputation is always the reference.
- **Posting locks the run:** a posted run cannot be edited — to correct it, create an adjusting run for the following month.
- **Overtime comes from attendance:** the run's hours are aggregated from approved attendance records, never invented.
- **End of service passes through approval before payment:** you cannot go from draft straight to paid.
- The journal entries are automatic: the payroll run (salary expense and liabilities against net payable), approval (end-of-service expense and liability), and settlement (disbursed from the cash box).

---

## Common errors and fixes

| Message as shown | Cause | Fix |
|---|---|---|
| "End-of-service benefit is zero" | A termination date before the hire date, or a zero salary | Check the hire and termination dates and the base salary |
| "Cannot pay before the benefit is approved" | Attempting to pay a draft record | Approve it first |
| "A cash box is required to settle the payment" | Paying end of service with no cash box | Select the cash box in the payment dialog |
| The run does not include an employee | The employee is not active or has no salary | Activate the record and enter the base |
| Overtime is zero despite work | Attendance records are incomplete, or check-out precedes check-in | Correct the attendance punches before running payroll |

---

## Tips

- Run payroll after closing the month's attendance — any late attendance will not enter the run's hours.
- Use overrides for individual cases (loans, one-off bonuses) and do not change the global components for one employee.
- Watch the balance of "end-of-service liability" (`21503`) — approved but unpaid benefits accumulate there.
- Set the end-of-service multipliers from HR policies according to your company's rules and local labour law before the first record.

---
title: "HR Settings — Policies and Payroll Components"
sidebarTitle: "HR Settings"
description: "The numeric values that govern leave, overtime, and end-of-service, and the earning and deduction elements the payroll engine reads on every run."
slug: "en/04-settings/07-hr-settings"
group: "Settings"
language: "en"
created: 2026-09-12
version: "0.36.21"
author: "Ahmed Almaghz"
---

# HR Settings — Policies and Payroll Components

![HR policies screen](../assets/settings/hr-policies.png)

<Info>
Two pages configure the HR module completely, and neither issues a document itself: **HR policies** feed the payroll
engine the numbers it uses to calculate leave, absence, overtime, and end-of-service, and **payroll components** define
the earning and deduction elements loaded automatically on every run. Set both before the first payroll run — afterward,
correcting them becomes a matter of the past that does not fix closed runs.
</Info>

- **Policies:** `/settings/hr-policies` — view `settings.view`, save `settings.edit`
- **Components:** `/settings/payroll-components` — view `settings.view`, add `settings.create`, edit `settings.edit`, deactivate `settings.delete`
- **Audit:** every save, add, edit, and deactivation is written to the audit log

```mermaid
flowchart LR
    A["HR policies"] --> B["Payroll engine"]
    C["Payroll components"] --> B
    D["Employee record: basic salary"] --> B
    E["Attendance: work and overtime hours"] --> B
    B --> F["Payroll run"]
    F --> G["Payslip"]
    F --> H["Payroll entry in the ledger"]
```

---

## Part one: HR policies

- **Access:** Settings ← HR Policies
- **Purpose:** edit the numeric values the HR engine uses in its calculations
- **Screen:** three cards — leave, work and overtime, end-of-service

### Fields and defaults

| Card | Field | Default | Description |
|---|---|---|---|
| Leave | Annual leave (days) | **21** days | Annual leave balance per employee per year |
| Leave | Sick leave (days) | **30** days | Sick leave balance |
| Leave | Emergency leave (days) | **30** days | Emergency leave balance |
| Work | Standard daily work hours | **8** hours | The basis for absence and overtime — must be greater than zero |
| Work | Late grace period (minutes) | **15** minutes | Lateness within it is not counted as absence |
| Work | Overtime multiplier | **1.5** × | Overtime hourly pay = hourly pay × this multiplier |
| End of service | First 5 years multiplier | **0.5** | One month's salary per year × 0.5 for the first five years |
| End of service | Multiplier beyond 5 years | **1.0** | One month's salary per year × 1.0 for years beyond five |

<Note>
**Unpaid leave** has no balance limit — it is recorded without a cap and needs no policy value.
</Note>

### Validation rules on save

- All values must be **non-negative** numbers; any non-numeric or negative input blocks saving with "Invalid numeric value".
- Standard work hours must be **greater than zero**, otherwise saving is blocked.
- Saving writes all eight values at once (even if you edited one), and is logged in the audit log as a single edit.

### How the engine calculates overtime

```
Hourly pay     = basic salary ÷ 30 ÷ standard work hours
Overtime hours = actual work hours − standard work hours (minimum zero)
Overtime value = hourly pay × overtime hours × overtime multiplier
```

**Example:** an employee with a basic salary of 100,000 YER and 8 standard hours worked 10 hours in a day:
hourly pay = 100,000 ÷ 30 ÷ 8 = 416.67 YER, and two overtime hours × 1.5 = 1,250 YER for that day.

<Warning>
Lateness is measured from the **official start of the work day** (08:00 by default) plus the late grace period.
Raising the grace period to a large number cancels lateness calculation entirely; and changing standard work hours
changes the hourly pay — and therefore the overtime value — for all employees.
</Warning>

### End-of-service preview

Below the two multiplier fields, a live formula shows the application before saving:

```
End-of-service payable = (first-5 multiplier × 5) + (beyond-5 multiplier × (n − 5)) × one month's salary
```

**Example:** an employee with a monthly salary of 100,000 YER who worked 8 years:

| Part | Calculation | Payable |
|---|---|---|
| First 5 years | 0.5 × 5 years = 2.5 months | 250,000 YER |
| Beyond 5 years | 1.0 × 3 years = 3 months | 300,000 YER |
| **Total** | 5.5 months | **550,000 YER** |

---

## Part two: payroll components

![Payroll components screen](../assets/settings/payroll-components.png)

- **Access:** Settings ← Payroll Components
- **Purpose:** define salary elements loaded automatically on every payroll run — transport allowance, loan deduction, insurance, tax

### Fields

| Field | Description | Required/Optional |
|---|---|---|
| Arabic name | The component name as it appears in the run and the payslip | Required |
| English name | The name in English | Optional |
| Code | A short code for the component — used as a key in overrides | Optional |
| Type | `earning` · `deduction` · `tax` · `insurance` · `net` | Required |
| Calculation method | `fixed` · `percentage` · `formula` | Required |
| Default amount | An amount in the currency if "fixed", or a percentage if "percentage" | Default 0 |
| Active | Only active components enter the run | Default: active |

<Note>
Three flags in the database — `affects_gross_salary`, `affects_tax`, and `affects_social_insurance` — are **derived
automatically from the type** and are not entered manually: an earning affects the gross, a tax affects the tax,
insurance affects social insurance. A deduction cannot be made part of the gross salary.
</Note>

### Component types

| Type | Color | Behavior in the run |
|---|---|---|
| Earning (`earning`) | Green | Added to the gross salary |
| Deduction (`deduction`) | Red | Deducted from the gross |
| Tax (`tax`) | Amber | Deducted — a tax element |
| Insurance (`insurance`) | Blue | Deducted — an insurance contribution |
| Net (`net`) | Grey | **Display only** — ignored in the additions and deductions calculation |

```mermaid
flowchart TB
    A["Basic salary"] --> B["Gross"]
    C["Earning component"] --> B
    D["Overtime"] --> B
    B --> E["Deductions"]
    F["Deduction component"] --> E
    G["Tax component"] --> E
    H["Insurance component"] --> E
    E --> I["Net salary"]
    J["net component"] -.->|"display only — no effect"| I
```

### Calculation method

| Method | Actual application | Example |
|---|---|---|
| `fixed` | The entered amount is used as is | Transport allowance = 30,000 YER per run |
| `percentage` | The amount is treated as a rate: value = basic × rate ÷ 100 | Housing allowance = 25% of basic |
| `formula` | Kept as a classification option; the engine uses the entered amount as is without evaluating an expression | An element managed with a manually computed amount |

<Warning>
Do not expect `formula` to evaluate a mathematical expression automatically — the actual calculation in the run relies
on `fixed` and `percentage` only. If you need a link to a percentage of basic, use `percentage` explicitly.
</Warning>

### Deletion = deactivation, not actual deletion

Defined components are **never permanently deleted**. The deactivate button asks for **confirmation** and then turns the
component "inactive": it disappears from new payroll runs, but stays saved with its name and values so old runs remain
understandable and reviewable.

---

## Step-by-step setup

<Steps>
  <Step title="Open HR policies">
    Settings ← HR Policies.
  </Step>
  <Step title="Copy your organization's regulations">
    Adjust the eight values to your labor law (defaults: annual 21, sick 30, emergency 30, overtime 1.5×, grace 15 minutes) and click "Save".
  </Step>
  <Step title="Add the fixed earnings">
    Payroll Components ← "New component" ← "Housing allowance", type `earning`, method `percentage`, amount 25.
  </Step>
  <Step title="Add the deductions">
    "Social insurance deduction", type `insurance`, method `percentage`, amount 5.
  </Step>
  <Step title="Review what appears on the payslip">
    Name the components clearly; the Arabic name appears as is on the payslip.
  </Step>
  <Step title="Try a test run">
    Create a run for one employee from the HR module, and confirm the allowance and deduction appeared automatically and the net matches your manual calculation.
  </Step>
</Steps>

---

## Rules and common mistakes

<AccordionGroup>
  <Accordion title="Does changing policies recalculate old runs?" icon="clock-rotate-left">
    No. A closed run stays at its values at creation time. The change applies to new runs and calculations only.
  </Accordion>

  <Accordion title="Why does the component not appear in the run?" icon="triangle-exclamation">
    Because it is inactive, or its type is `net` (display only), or its code is not linked to any employee in the run.
    Start with activation, then review the type.
  </Accordion>

  <Accordion title="Which figure is the percentage calculated from?" icon="calculator">
    From the **basic salary** fixed on the employee record, not from total earnings. So a 25% allowance for an employee
    with a basic of 100,000 = 25,000 always, whatever their other allowances.
  </Accordion>

  <Accordion title="I want to remove a component entirely" icon="lock">
    Actual deletion is deliberately unavailable because old runs need it to understand their numbers. Use "Deactivate" —
    it disappears from new runs and remains in old ones.
  </Accordion>
</AccordionGroup>

| Message/Behavior | Cause | Fix |
|---|---|---|
| "Invalid numeric value" when saving policies | A text or negative input in one of the fields | Enter positive numbers only, with work hours > 0 |
| The component does not appear in the run | It is inactive | Reactivate it from the components list |
| The percentage amount is calculated far too high | You entered the absolute amount in the percentage field (30000 instead of 30) | Edit the component and enter the percentage |
| Overtime is zero despite long hours | Actual hours do not exceed standard hours, or the overtime multiplier = 0 | Review the hours and the overtime multiplier |
| I want to remove a component entirely | The delete button does not exist | Use "Deactivate" — actual deletion is unavailable |
| The save/deactivate button does not appear | You lack `settings.edit` or `settings.delete` | Request the permission from the system administrator |

---

## Tips

- **Copy the labor regulations verbatim** into the policies page — the payroll engine applies them without exceptions.
- **Name components clearly** ("Housing allowance 25%") because the name appears as is on the printed payslip.
- **Review the overtime multiplier with the late grace period together** — both change the same month's pay.
- **Review inactive components periodically**; reactivating an old one is cheaper than creating a duplicate under a new name.
- **Take a backup** once the policies settle — it is your return point if you make a mistake in a bulk edit.

---

<CardGroup cols={2}>
  <Card title="Employees and Attendance" icon="users" href="/en/12-hr/01-employees-attendance">
    The employee record and work hours the engine reads.
  </Card>
  <Card title="Payroll and End of Service" icon="calculator" href="/en/12-hr/02-payroll-eos">
    How these policies are applied in the run and in the settlement calculation.
  </Card>
  <Card title="Default Accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    The payroll and payable accounts the run is posted to.
  </Card>
  <Card title="Backup" icon="database" href="/en/04-settings/08-backup-database">
    Save the policies and components before any broad change.
  </Card>
</CardGroup>

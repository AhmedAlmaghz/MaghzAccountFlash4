---
title: "Human Resources"
sidebarTitle: "Employees"
description: "Employees, departments, attendance, leave, payroll, and end of service — a complete HR engine in one cycle."
slug: "en/12-hr/index"
group: "Human Resources"
language: "en"
created: 2026-09-12
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Human Resources

<Info>
**The employees module is not an archive — it is a calculation engine.** Every derived figure (lateness,
overtime, leave balance, net salary, end-of-service gratuity) is computed from the policies configured in
[HR settings](/en/04-settings/07-hr-settings), never typed by hand.
</Info>

![HR hub](../assets/hr/hub.png)

- **Access:** Sidebar ← Employees (`/hr`)
- **Permissions:** `hr.view` to view, `hr.create` to add, `hr.edit` to edit, `hr.delete` to delete

---

## Module pages

| Page | Route | What it holds |
|---|---|---|
| **Employees** | `/hr/employees` | The full employee record that feeds payroll and end of service |
| **Departments** | `/hr/departments` | The organisation structure and employee allocation |
| **Attendance** | `/hr/attendance` | The daily attendance log with inferred lateness and overtime |
| **Payroll** | `/hr/payroll` | The monthly payroll run with its components and deductions |
| **Leave** | `/hr/leaves` | Leave requests and their balances |
| **End of service** | `/hr/end-of-service` | The end-of-service gratuity by years of service |

---

## The HR cycle

```mermaid
flowchart TB
    A[Departments] --> B[Employee record]
    B --> C[HR policies]
    C --> D[Daily attendance]
    C --> E[Leave]
    D --> F[Payroll run]
    E --> F
    F --> G[Journal entries]
    B --> H[End of service]
    C --> H
    H --> G
```

<Note>
**Note that everything returns to the journal entries.** Payroll is not an isolated screen — posting the
run creates an entry for salary expense, deductions, and payables. That is what makes HR part of the books
rather than a system running beside them.
</Note>

---

## What each file covers

<CardGroup cols={2}>
  <Card title="Employees, attendance, and leave" icon="users" href="/en/12-hr/01-employees-attendance">
    Employee records and departments, the attendance log with inferred lateness and overtime, and leave management with balances.
  </Card>
  <Card title="Payroll and end of service" icon="coins" href="/en/12-hr/02-payroll-eos">
    Salary components, the monthly pay run cycle, deductions, and the end-of-service gratuity.
  </Card>
</CardGroup>

---

## Related reports

| Report | What it answers |
|---|---|
| **Payroll run** | How much each employee earned this month, and from which components? |
| **Attendance** | Who showed up, who was late, and who exceeded the overtime cap? |
| **End of service** | How much would be due if an employee left today? |

All open from the [Reports Hub](/en/14-reports/02-reports-hub) under `reports.view`.

---

![Attendance report — presence, absence, and lateness per employee](../assets/reports/attendance-report.png)

## Important rules

<AccordionGroup>
  <Accordion title="Policies before data" icon="gear">
    Set [HR settings](/en/04-settings/07-hr-settings) and the salary components **before** entering
    employees. An employee inherits the policies at the moment of creation, and a later policy change does
    not recompute the past.
  </Accordion>

  <Accordion title="The hire date drives everything" icon="calendar">
    Years of service (used for end of service) are computed from the hire date. An error in this field
    means an error in the entire end-of-service gratuity — check it carefully.
  </Accordion>

  <Accordion title="Attendance feeds payroll" icon="clock">
    The payroll run pulls lateness hours and overtime from the attendance log. Do not issue a run for a
    month whose attendance is not entered — the result will be silently short.
  </Accordion>

  <Accordion title="End of service has its own rules" icon="file-invoice">
    The end-of-service gratuity is computed from the company policy, years of service, and the last salary.
    It posts as its own expense, not as an adjustment to a previous payroll.
  </Accordion>
</AccordionGroup>

---

<CardGroup cols={2}>
  <Card title="HR settings" icon="gear" href="/en/04-settings/07-hr-settings">
    The policies and salary components that every calculation depends on.
  </Card>
  <Card title="Accounting" icon="calculator" href="/en/06-accounting/index">
    How the payroll run appears in the journal.
  </Card>
</CardGroup>

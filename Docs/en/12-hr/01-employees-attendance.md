---
title: "Employees, Attendance, and Leave — User Guide"
sidebarTitle: "Employees, Attendance, and Leave"
description: "Employee records and departments, a daily attendance log that infers lateness and overtime, and leave management with balances."
slug: "en/12-hr/01-employees-attendance"
group: "Human Resources"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Employees, Attendance, and Leave — User Guide

<Info>
This file covers the foundation of HR data: the employees screen (a full record that feeds payroll runs
and end of service), the departments screen, the daily attendance log, and the leave screen. Every derived
figure — lateness, overtime, balances — is computed by the HR engine itself from the policies configured
in settings.
</Info>

- **Access:** Sidebar ← Employees
- **Permissions:** `hr.view` to view, `hr.create` to add, `hr.edit` to edit, `hr.delete` to delete

---

## Employees

![Employees list](../assets/hr/employees.png)

![HR hub](../assets/hr/hub.png)

### The employees screen

- **Access:** Employees ← Employees.

### Employee record fields

| Field | Description | Required |
|---|---|---|
| Employee number | An internal identifier | Required |
| Name | The full name | Required |
| National ID | The employee's identity document | Optional |
| Contact details | Phone / email | Optional |
| Department | From the departments screen | Optional |
| Position | The job title | Optional |
| Grade | A job grade | Optional |
| Hire date | Derives years of service (for end of service) | Required |
| End of service date | Filled in when the employee leaves | Optional |
| Base salary | The source of truth for payroll accounting — the basis of the payroll run and end of service | Required |
| Active | Only an active employee appears in payroll runs | Required |
| Photo / attachments | The employee's files | Optional |
| **Opening balance** | **Advances and loans owed by the employee** at the start of system use — posted through opening balance equity | Optional |

<Note>
**Opening balance:** entered once when the employee is created, and it cannot be edited after posting (a
"Posted" alert appears). The value represents the employee's old advances, and it is booked within the
opening balance entries so the employee statement is consistent from day one.
</Note>

---

## Departments

- **Access:** Employees ← Departments — a full CRUD screen (add, edit, delete).
- Each department has a name and a description, and is used to group employees and in attendance and payroll reports.
- A department linked to employees cannot be deleted — reassign them to another department first.

---

![Departments — the department tree that drives reporting and filtering](../assets/hr/departments.png)

## Attendance

![Attendance log screen](../assets/hr/attendance.png)

### The attendance screen

- **Access:** Employees ← Attendance.
- **Purpose:** one record per **employee / day**: check-in time, check-out time, and status.

### Attendance record fields

| Field | Description |
|---|---|
| Employee + date | The record key |
| Check-in / check-out | Accepts a **time only** (`08:20`) or a **full timestamp** (`2026-08-31 08:20`) — the engine extracts the time from either format |
| Status | **Present / Absent / Late / On leave** |

### What the engine infers automatically

The engine reads the check-in and check-out punches and the HR policies, then computes:

| Inference | Formula |
|---|---|
| **Lateness** | Check-in after the official start + a **15-minute grace period** (configurable via `hr.lateGraceMinutes`). Example: official start 08:00 — a check-in at 08:14 is not late, and a check-in at 08:16 is late |
| **Overtime** | Worked hours − **8 standard hours** (configurable via `hr.standardWorkHours`), never below zero |
| Worked hours | Check-out − check-in |

<Note>
The overtime inferred here feeds the payroll run (the "overtime" component in the formula). No overtime is
computed for an absent employee or for an incomplete set of punches.
</Note>

---

## Leave

### The leave screen

- **Access:** Employees ← Leave.

### Leave request fields

| Field | Description |
|---|---|
| Employee | The requester |
| Type | **Annual / sick / emergency / unpaid** |
| From / to | The leave period — the day count includes both ends |
| Reason | Free description |

### Request lifecycle

| Status | Meaning | Transitions |
|---|---|---|
| **Pending** | Awaiting the manager's decision | → Approved / rejected / cancelled |
| **Approved** | Counted against balances | Final |
| **Rejected** | Rejected and excluded from balances | Final |
| **Cancelled** | Cancelled before or after approval | Final |

### Annual entitlement balances

Each type has an annual entitlement from the HR policies (configurable):

| Type | Default entitlement | Notes |
|---|---|---|
| Annual | 21 days per year (`hr.leave.annualDays`) | Approved and pending requests are deducted from the balance |
| Sick | 30 days per year (`hr.leave.sickDays`) | |
| Emergency | 30 days per year (`hr.leave.emergencyDays`) | |
| **Unpaid** | **Unlimited** | No cap — its value is deducted from the month's salary in the payroll run |

The leave screen shows, for each employee, the entitlement, the amount used, and the remainder for each
type.

### The overlap report

When a leave is created or approved, the system checks for intersection with the employee's other leaves:
two periods overlap if `start of first ≤ end of second AND start of second ≤ end of first`. Overlapping
leaves appear in the **overlap report** so you can correct them before approving payroll.

---

![Leave — requests with type, dates, and approval status](../assets/hr/leaves.png)

## Step-by-step workflow — an example

1. Create the "Production" department from the departments screen.
2. Create the employee "Ahmed Saleh": hire date 2022-03-01, base salary 150,000 YER, opening balance 40,000 (an old advance).
3. Record his attendance on 2026-09-10: check-in `08:25`, check-out `17:30` → the engine infers: **late** (after 08:15), 9.05 worked hours, and **1.05 hours of overtime**.
4. Submit an annual leave for him from 2026-09-20 to 2026-09-24 (5 days) → pending → the manager approves it → his annual balance drops by 5 days.

---

## Important rules

- **The base salary on the record is the source of truth** — the payroll run and end of service read from it, and any derived figure supplied by the user is ignored.
- The "on leave" attendance status produces neither lateness nor overtime.
- A pending leave counts against the balance (conservatively) until it is rejected or cancelled.
- Deleting an employee who has attendance or payroll records is normally not allowed — deactivate them instead.

---

## Common errors and fixes

| Problem | Cause | Fix |
|---|---|---|
| The employee does not appear in the payroll run | Not active, or a zero salary | Activate the record and enter the base salary |
| Lateness is not computed | The check-in falls inside the grace period, or the status was set manually | Check the grace period (15 minutes) and the status |
| The leave balance does not match | Old pending requests are holding the balance | Review the pending requests and decide on them |
| The opening balance cannot be edited | It was posted with the opening balances | Adjust it through a manual settlement entry with your accountant |

---

## Tips

- Enter attendance punches daily (or import a department in one go) — payroll runs read the aggregated overtime from them.
- Configure the HR policies (grace period, standard hours, balances) before the first payroll run so every month stays consistent.
- Record new advances as financial records, not as edits to the opening balance — the opening balance is for old balances only.

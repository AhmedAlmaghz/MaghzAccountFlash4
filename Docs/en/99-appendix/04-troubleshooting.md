---
title: "Troubleshooting — from Symptom to Fix"
sidebarTitle: "Troubleshooting"
description: "The most common MaghzAccount problems ordered by symptom: what you see on screen, its likely cause, and the practical fix."
slug: "en/99-appendix/04-troubleshooting"
group: "Appendices"
language: "en"
created: 2026-09-12
version: "1.15.0"
author: "Ahmed Almaghz"
---

# Troubleshooting — from Symptom to Fix

<Info>
Most reports start with "the system is not working", while the truth is an ungranted permission, an unposted document, or an insufficient balance. This page is ordered by **what you see**, not by module name, and every item reads symptom, cause, fix.
</Info>

## Start here

Before searching a section, let this decision guide you. The first cause in the system — by a wide margin — is permissions.

```mermaid
flowchart TD
    S["A problem appeared"] --> Q1{"An element is missing? Menu, button, report"}
    Q1 -->|"Yes"| P1["RBAC permission — check the permissions matrix"]
    Q1 -->|"No"| Q2{"Save or post was rejected?"}
    Q2 -->|"Entry"| E1["Debit does not equal credit"]
    Q2 -->|"Stock"| E2["Warehouse balance is insufficient"]
    Q2 -->|"Numbering"| E3["Document sequence exhausted"]
    Q2 -->|"No"| Q3{"A figure does not match expectation?"}
    Q3 -->|"Yes"| R1["Date, status, or ownership filter"]
    Q3 -->|"No"| Q4{"Does it affect the books?"}
    Q4 -->|"Yes"| A1["Unposted document or reversing entry needed"]
    Q4 -->|"No"| A2["Designed behaviour — see the FAQ"]
    P1 --> FIX["Grant the permission, then re-login"]
    E1 --> FIX2["Adjust amounts until they balance"]
    E2 --> FIX3["Supply the balance or transfer stock"]
    E3 --> FIX4["Widen the range or create a sequence"]
    R1 --> FIX5["Reset the filters"]
    A1 --> FIX6["Reversing entry or a return"]
```

---

## Sign-in and session

<AccordionGroup>
  <Accordion title="Invalid username or password" icon="lock">
    **Cause:** a typo, an Arabic keyboard or Caps Lock enabled, a suspended user, or a role change that left the account unusable.

    **Fix:** check the input language and Caps Lock first — that is half of all cases. Then sign in with an admin account and confirm the user is active under Settings ← Users. If the password is forgotten, reset it from the user card.
  </Accordion>
  <Accordion title="Automatic sign-out after thirty minutes" icon="clock-rotate-left">
    **Cause:** an inactive session. The system signs a user out after 30 minutes of inactivity — a security policy that protects the books on an unattended machine.

    **Fix:** sign in again. Any activity (click, typing, scrolling) resets the timer, so someone actually working is not signed out.
  </Accordion>
  <Accordion title="The session kicks me out immediately on another browser or device" icon="shield">
    **Cause:** session protection is bound to the device and browser fingerprint; a session cannot be cloned to another device.

    **Fix:** use the same browser, or sign in separately on each device. This protection stops a session being copied to an unauthorized machine.
  </Accordion>
  <Accordion title="I granted a permission and nothing changed" icon="key">
    **Cause:** session permissions are read at sign-in and not refreshed in an open session.

    **Fix:** ask the user to sign out and back in. If menus still do not appear, confirm the permission was added to the **role** the user actually holds.
  </Accordion>
</AccordionGroup>

![Sign-in screen](../assets/getting-started/login.png)

## Accounting and entries

<AccordionGroup>
  <Accordion title="Saving an entry failed because debit does not equal credit" icon="calculator">
    **Symptom:** a rejection message on save, with two different totals.

    **Cause:** the rule `debit = credit` is enforced on every entry; there is no exception and no override.

    **Fix:** read the difference shown at the top of the screen — it is the exact error amount. Adjust the amounts until the two sides match, or delete a duplicate line. Do not keep pressing save; the message does not change with repetition.
  </Accordion>
  <Accordion title="Account is locked, or deletion of an account is refused" icon="sitemap">
    **Cause:** the account carries posted movements; a restrict rule prevents deleting an account with entries to preserve historical balances.

    **Fix:** do not delete the account. Deactivate it so it stops appearing in new lists, or reclassify its movements to a replacement account with adjustment entries. Hard deletion is available only for an account with no movements at all.
  </Accordion>
  <Accordion title="A receipt voucher failed for a missing sequence number" icon="list-check">
    **Cause:** the voucher numbering sequence is not configured, is disabled, or has exhausted its range (it reached the last allowed number).

    **Fix:** Settings ← Document sequences ← confirm a sequence exists for receipt vouchers (`RV-`), that it is active, and that its range is not exhausted. If exhausted, widen it or create a new sequence with a different prefix.
  </Accordion>
  <Accordion title="Account balances look wrong after editing an entry" icon="floppy-disk">
    **Cause:** a posted entry cannot be edited. If you "edited" a posted entry you created a new movement on top of the old one, or you edited a draft and then posted it, doubling the effect.

    **Fix:** never correct a posted entry by editing. Create a **reversing entry** that cancels its effect entirely, then a new correct entry. Then open the trial balance and confirm the balance is what you expect.
  </Accordion>
  <Accordion title="Document numbers skip values" icon="arrow-down-wide-short">
    **Cause:** a document failed to save **after** its number was generated (unbalanced entry, insufficient balance, a disconnect). The sequence never rolls back.

    **Fix:** nothing to repair. Skipped numbers are normal and do not mean lost data — the burned number was used by no document. Investigate why the save failed at the time.
  </Accordion>
  <Accordion title="Required accounts not found when posting any document" icon="sitemap">
    **Cause:** a mandatory key in Default Accounts is blank, or is bound to a group account that accepts no entries.

    **Fix:** open Settings ← Default Accounts and look for the red "required" badge. Bind every required row to an active leaf account, then post again.
  </Accordion>
</AccordionGroup>

---

## Sales and point of sale

<AccordionGroup>
  <Accordion title="A cash invoice shows as paid automatically" icon="receipt">
    **Cause:** intended behaviour. A cash invoice is recorded fully paid at posting, because payment is part of its creation and is tied to the cash account.

    **Fix:** do not create a receipt voucher for it — receipt vouchers are for credit invoices. Doing so duplicates the collection and inflates the cash balance with no offset. Just confirm the chosen cash account is correct.
  </Accordion>
  <Accordion title="Stock dropped after posting an invoice" icon="warehouse">
    **Cause:** posting issues the quantity from the warehouse named in the invoice header, or from the warehouse with the highest balance when none is named.

    **Fix:** this is correct — posting, not saving, moves stock. Review the item movements under Inventory ← Stock movements. If the wrong warehouse was used, correct it with a stock transfer (`TRF-`), not by deleting the posted document.
  </Accordion>
  <Accordion title="The invoice I need does not appear in the list" icon="filter">
    **Cause:** most likely the "my documents only" filter: your role holds `sales.own` and a colleague created the invoice. The second possibility is a status or date filter.

    **Fix:** clear the status and date filters, then search by invoice number directly. If it appears by number but not in the list, the cause is ownership — ask your manager to open it or change the role.
  </Accordion>
  <Accordion title="A point-of-sale cart disappeared" icon="box">
    **Cause:** the cart is held with `F10`, so it is not in the active cart but has not been deleted.

    **Fix:** open the held-carts list in the till screen and restore the cart by its time-based name. Held carts are stored locally on the device, so they appear on that device only.
  </Accordion>
  <Accordion title="POS sales do not appear in the sales invoices list" icon="cash-register">
    **Cause:** point-of-sale receipts use an independent numbering starting `POS-` and are recorded in the same register under a distinguishing column, not as an `INV-` invoice.

    **Fix:** search the `POS-...` number directly, or go to the point-of-sale reports. Do not look for them under a "sales invoice" filter, because they are not one.
  </Accordion>
  <Accordion title="A Z-report drawer variance has no entry" icon="cash-register">
    **Cause:** a zero variance creates no entry at all; an entry is created only for a real difference between counted and expected.

    **Fix:** if the difference is zero there is nothing to do. If it is real, find the variance entry in the journal — it posts automatically when the shift closes.
  </Accordion>
</AccordionGroup>

---

## Inventory and manufacturing

<AccordionGroup>
  <Accordion title="Insufficient stock to issue materials when starting a work order" icon="industry">
    **Cause:** BOM quantities × batch count exceed the balance available in the warehouse the order issues from.

    **Fix:** buy the materials or transfer them to that warehouse first, or adjust the batch count or BOM quantities to match what is available. The gate refuses the issue deliberately instead of creating a negative balance.
  </Accordion>
  <Accordion title="A stock adjustment with zero difference does not post" icon="arrows-rotate">
    **Cause:** a zero difference means the count matched the system, so there is no accounting effect — no entry without an amount.

    **Fix:** nothing required. Only adjustments with a real difference post and affect the accounts. The proof of the match appears in the stock count variance report.
  </Accordion>
  <Accordion title="Item cost looks unreasonable after an adjustment" icon="calculator">
    **Cause:** the enhanced adjustment (`v0.36.13`) computes quantity and cost automatically from the system balance, and may pull cost from a different layer or average than you expect.

    **Fix:** review the stock valuation report (`stock-valuation`) and the item movements before and after the adjustment. Under FIFO, an adjustment consumes from the oldest layer.
  </Accordion>
  <Accordion title="An item does not appear in shortage reports" icon="triangle-exclamation">
    **Cause:** the min stock alert is not set, the balance is above it, or the item is not active.

    **Fix:** set the alert on the item card for each warehouse and confirm the item is active. Without a threshold there is no alert.
  </Accordion>
  <Accordion title="A stock transfer was refused because both warehouses are the same" icon="warehouse">
    **Cause:** a transfer (`TRF-`) changes the location of the quantity, not the total.

    **Fix:** pick a different warehouse. To correct the quantity itself, use an adjustment (`ADJ-`) with a documented reason.
  </Accordion>
</AccordionGroup>

---

## Permissions and access

<AccordionGroup>
  <Accordion title="An entire module menu is missing" icon="columns">
    **Cause:** your role holds no view or create permission in it, and the sidebar hides modules you may not use rather than disabling them.

    **Fix:** ask a manager to grant the permission under Settings ← Roles, then sign in again. Check the permissions matrix to see what your role actually holds.
  </Accordion>
  <Accordion title="The create or export buttons never appear" icon="filter">
    **Cause:** buttons are hidden with their permission, not disabled. A missing button is evidence of a missing `module.create` or `reports.export`.

    **Fix:** the same permission path. Do not hunt for a disabled button — you will not find one. After the grant and a re-login it appears.
  </Accordion>
  <Accordion title="The custom report builder is missing" icon="chart-line">
    **Cause:** it requires `reports.custom`, which is separate from `reports.view` and is not implied by it.

    **Fix:** ask for `reports.custom` specifically. Holding `reports.view` opens the reports hub only; the builder constructs a report from nothing.
  </Accordion>
  <Accordion title="The roles page is read-only" icon="shield">
    **Cause:** your role is not `admin` or `super_admin`, or the role shown is a protected system role.

    **Fix:** the six system roles cannot be edited — use the "copy" button to create an editable custom role, then edit it and assign users to it.
  </Accordion>
  <Accordion title="The audit log does not open" icon="clock-rotate-left">
    **Cause:** viewing the log requires `settings.audit_log`, which is not part of `settings.view`.

    **Fix:** request `settings.audit_log` for your role, then sign in again.
  </Accordion>
</AccordionGroup>

![Audit log](../assets/users-roles/audit-log.png)

---

## The "Maghz" AI assistant

<AccordionGroup>
  <Accordion title="An amber confirmation card waits and does nothing" icon="robot">
    **Cause:** the assistant requested a write and the system is waiting for your decision — correct behaviour, not a hang.

    **Fix:** read the summary and press "Approve" to run it or "Reject" to cancel. The card does not disappear without a decision, deliberately, to prevent silent writes into the books.
  </Accordion>
  <Accordion title="A tool card shows an error after approval" icon="triangle-exclamation">
    **Cause:** a temporary connection failure to the model provider, or a call quota exceeded.

    **Fix:** retry after a moment. If the error repeats, check the provider and key in the assistant settings (`ai.settings`) and confirm the network.
  </Accordion>
  <Accordion title="A batch of operations stopped midway" icon="arrows-rotate">
    **Cause:** a manual stop, an item failing on a prior failure, or the app closing during execution.

    **Fix:** use the resume/retry buttons for the failed items in the progress card. Batch state is stored in the database, so it survives an app restart and resumes where it stopped.
  </Accordion>
  <Accordion title="The assistant does not see a module" icon="lock">
    **Cause:** that module's tools are filtered by your permissions; what you do not hold, the assistant cannot reach.

    **Fix:** request the appropriate permission for your role, then start a new conversation. The assistant never bypasses RBAC and never reads what you may not read.
  </Accordion>
</AccordionGroup>

---

## Data and reports

<AccordionGroup>
  <Accordion title="Database connection problems" icon="database">
    **Cause:** the PostgreSQL service is down, or the host, port, or credentials are wrong.

    **Fix:** confirm the service is running on the server, review the connection settings on the database setup screen, then restart the app. Check the service before retrying.
  </Accordion>
  <Accordion title="The app runs with no data after changing device" icon="floppy-disk">
    **Cause:** desktop mode reads from the shared database; connecting to another database makes the data look empty.

    **Fix:** review the connection settings and compare them with the original server. The data is not lost — you are looking at a different database.
  </Accordion>
  <Accordion title="A report shows unexpected figures" icon="chart-line">
    **Cause:** three recurring causes — a wrong date filter, cancelled or unposted statuses being excluded, or ownership filtering (`own`).

    **Fix:** reset the period, then clear status filters, then check your role. The next section gives the exact order.
  </Accordion>
  <Accordion title="A sales report total does not match the sum of my invoices" icon="calculator">
    **Cause:** reports exclude cancelled invoices from all their arithmetic, and may exclude drafts.

    **Fix:** check the status of the invoices you added by hand. The difference is usually the value of a cancelled invoice or an unposted draft.
  </Accordion>
  <Accordion title="PDF export opens no file" icon="file-invoice">
    **Cause:** the old path relied on a pop-up window that a browser may block, or on an older Android build without the native print bridge.

    **Fix:** on web, refresh the page and export again; on Android, update the app and export again — the native print dialog opens (printer or Save as PDF). If the Arabic type looks poor in the PDF, try HTML or Excel — higher fidelity for Arabic.
  </Accordion>
</AccordionGroup>

![Database settings](../assets/settings/database.png)

---

## Quick diagnosis table

| Symptom | First check | Usual fix |
|---|---|---|
| A button or menu is missing | The role's permissions | Grant the permission and re-login |
| An invoice is not visible | The `own` filter or the status | Clear the filter or request access |
| A document will not post | Stock, balance, or numbering | Address the cause named in the message |
| An entry is rejected | Debit is not equal to credit | Adjust amounts until they match |
| A document number was skipped | An earlier save failure | Nothing — normal |
| A strange stock balance | The named warehouse | A stock transfer (`TRF-`) |
| A shift drawer variance | The physical count | Posts automatically when the shift closes |
| Unexpected report figures | Period, status, ownership | Reset the filters |
| "Required accounts not found" | Default Accounts | Bind the mandatory keys |

<Warning>
Do not try to "fix" a posted document by deleting it or editing the database directly. Every correction has a documented path: a reversing entry, a return, or an adjustment. Bypassing them corrupts the audit trail and makes balances unexplainable.
</Warning>

<Tip>
When you contact support, send three things only: the time of the problem, the message text exactly as shown, and the last operation that succeeded before it. Those three shorten diagnosis more than any general description.
</Tip>

## Tips

- **Ask first: is this a permission problem?** — many "missing" items are RBAC, not a fault.
- **Read the message and do not keep clicking**: the failure message describes the real cause (balance, balance sheet equality, numbering) and repeating the attempt does not change it.
- **The audit log is your memory**: "who deleted it, who edited it, when?" is answered there, and it requires `settings.audit_log`.
- **Check in order before filing a report**: is there a warehouse with a balance? will the entry balance? is a numbering sequence active? — three checks solve most posting cases.
- **Document the exceptions**: if a specific error repeats weekly, it is a configuration or training gap, not a passing incident.

---

<CardGroup cols={2}>
  <Card title="Permissions matrix" icon="shield" href="/en/99-appendix/02-permissions-matrix">
    The table that answers "why can't I see this?" in most cases.
  </Card>
  <Card title="FAQ" icon="circle-check" href="/en/99-appendix/05-faq">
    Recurring questions about posting, stock, payroll, and data.
  </Card>
  <Card title="Journal entries" icon="file-invoice" href="/en/06-accounting/02-journal-entries">
    Why a posted entry is not edited, and how the reversing entry is created.
  </Card>
  <Card title="Financial controls" icon="list-check" href="/en/06-accounting/05-financial-controls">
    The rules that prevent unbalanced entries and movements on group accounts.
  </Card>
</CardGroup>

---
title: "FAQ — Direct Answers"
sidebarTitle: "FAQ"
description: "Short answers to the questions that repeat every day about posting, stock, payroll, currencies, permissions, and data in MaghzAccount."
slug: "en/99-appendix/05-faq"
group: "Appendices"
language: "en"
created: 2026-09-12
version: "0.36.19"
author: "Ahmed Almaghz"
---

# FAQ — Direct Answers

<Info>
Every question here came from a real user, and every answer ends with a practical decision rather than a theory lesson. Find the question that resembles your case, then apply the decision — do not memorize the answer. If your question is missing, ask "Maghz" with `Ctrl + Shift + K` or start from the troubleshooting page.
</Info>

## Entries and posting

<AccordionGroup>
  <Accordion title="Can I edit a posted journal entry?" icon="lock">
    No. Posting approves the entry permanently and locks it against editing, a basic safeguard for the integrity of the books: a report printed yesterday must still be correct today. Only drafts are freely editable and deletable.
  </Accordion>
  <Accordion title="How do I correct a mistake after posting?" icon="arrows-rotate">
    There is no hidden undo; correction is done with proper accounting:

    1. A **reversing entry** with the same amounts in the opposite direction, naming the reason in the description.
    2. A **return** (`SRT-` for sales or `PRT-` for purchases) for document errors, which returns the stock and cancels the effect of the original.
    3. Then re-enter the correct transaction as a draft and post it.

    Every step is recorded in the audit log with your name and the time, so the correction history stays explainable.
  </Accordion>
  <Accordion title="What exactly happens when I post a sales invoice?" icon="receipt">
    Posting is one integrated operation that never completes partially:

    - The journal entry is created (debit customer or cash, credit revenue and tax).
    - Stock is deducted from the warehouse named in the header.
    - The customer and account balances update.
    - The document is locked against editing, so any later correction is a return.

    A failure at any step cancels the whole operation — no invoice without an entry, and no deducted stock without an invoice.
  </Accordion>
  <Accordion title="Why does the entry not appear in reports?" icon="filter">
    Because it is a **draft**. A draft enters no trial balance, no income statement, and no financial report until it is posted. If you posted it and it still does not appear, confirm you posted it in the right period; entries appear by entry date, not creation date.
  </Accordion>
  <Accordion title="Can I unpost an invoice to fix its date?" icon="clock-rotate-left">
    There is no unposting. If the date is wrong, create a return for the original dated at the correction, then re-enter the document with the correct date. Closed accounting periods block posting into an old date in the first place — deliberately.
  </Accordion>
</AccordionGroup>

```mermaid
flowchart TD
    E["A mistake found after posting"] --> Q{"What kind of mistake?"}
    Q -->|"Amount or account"| R["Reversing entry, then a correct entry"]
    Q -->|"Goods came back"| S["Return SRT- or PRT-"]
    Q -->|"Wrong date"| T["Return plus re-entry"]
    Q -->|"Stock quantity"| U["Adjustment ADJ- with a documented reason"]
    R --> L["The audit log records every step"]
    S --> L
    T --> L
    U --> L
```

---

## Sales and point of sale

<AccordionGroup>
  <Accordion title="When should I use point of sale instead of a sales invoice?" icon="cash-register">
    | Use point of sale | Use a sales invoice |
    |---|---|
    | A quick cash sale in front of the customer, by barcode | A credit sale to a registered customer with payment terms |
    | A cashier on a shift with a cash drawer | A transaction needing a quotation or complex pricing |
    | A simple receipt numbered `POS-` | A formal document numbered `INV-` followed by collection |

    Both move stock and create an entry at posting with the same rigor. The difference is entry speed and document shape, not the accounting effect.
  </Accordion>
  <Accordion title="Is the shift per cashier?" icon="users">
    Yes — each cashier has a separate shift opened with a float and closed with a Z report showing sales and the drawer variance. One cashier's Z report never mixes with a colleague's sales.

    Never share one user account between two cashiers, or the shifts and the "my shifts only" permission (`pos.own`) blur, and it stops being clear who sold what.
  </Accordion>
  <Accordion title="Why did a cash invoice show as paid on its own?" icon="circle-check">
    Because a cash invoice is settled immediately, so the system records it fully paid at posting, tied to the cash account. Do not create a receipt voucher for it afterwards — receipt vouchers are for credit invoices, and adding one here duplicates the collection and inflates the drawer.
  </Accordion>
  <Accordion title="What is the VAT rate?" icon="percent">
    It depends on the company's tax jurisdiction: **Saudi Arabia 15%** (`SA`), UAE 5% (`AE`), Egypt 14% (`EG`), Yemen 0% (`YE`). It is set on the tax type, and posting reads `default_vat_output` and `default_vat_input` from Default Accounts.
  </Accordion>
  <Accordion title="How does a discount interact with tax?" icon="percent">
    The standard order: **discount first, then tax on the net**. Example at 15%:

    | Step | Calculation | Result |
    |---|---|---|
    | Subtotal | — | 100,000 |
    | 10% discount | 100,000 × 10% | 10,000 |
    | Net | 100,000 − 10,000 | 90,000 |
    | 15% tax | 90,000 × 15% | 13,500 |
    | **Total** | 90,000 + 13,500 | **103,500** |

    Computing tax on the pre-discount subtotal is a common error that inflates the return.
  </Accordion>
  <Accordion title="Can I cancel the discount or tax at the line level?" icon="tag">
    No — cancellation is at the **header only** since `v0.36.8`. Discount and tax are computed for the whole invoice, then distributed across items. To change one item's treatment, adjust its price or use an item with a different tax rate.
  </Accordion>
</AccordionGroup>

---

## Inventory

<AccordionGroup>
  <Accordion title="Does deleting a document restore stock?" icon="warehouse">
    - **Deleting a draft**: it never touched stock, because the draft was not posted and deducted nothing.
    - **Undoing a posted document**: not by deletion, because a posted document is not deleted. It is done with a **return**, and the return puts the quantity back into the warehouse.

    The general rule: anything that deducted stock is corrected only by a documented reverse movement — a return or an adjustment.
  </Accordion>
  <Accordion title="What is the difference between product type and category?" icon="tag">
    - **Product type** is a single functional classification that defines how the system treats the item: raw material, semi-finished, finished good. It drives the item's path through purchasing and manufacturing.
    - **Category** is an organization for display and reports, and an item may belong to more than one category at once, such as "Beverages" and "Imported".

    Product filters use both, and the dashboard's category shares are built on categories, not types.
  </Accordion>
  <Accordion title="How do I enter opening balances?" icon="floppy-disk">
    Before the first movement: enter opening balances for cash, bank, inventory, customer receivables, and supplier payables through an opening entry or the dedicated opening-balance fields. Starting activity before the balances leaves the balance sheet and aging short, and fixing it later with adjustment entries is painful.
  </Accordion>
  <Accordion title="In which unit is an item stored?" icon="box">
    Always the base unit. Alternate units (carton, dozen) are used for entry only, and the system converts them to base units with the conversion factor. The stock report shows base units only, and cost is calculated on that basis.
  </Accordion>
  <Accordion title="When does stock move: save or post?" icon="plus">
    **Posting.** Saving (or leaving a draft) moves no quantity and creates no entry. That is why you can find a saved invoice with stock unchanged — correct behaviour, not a fault.
  </Accordion>
  <Accordion title="What changed in the stock adjustment?" icon="arrows-rotate">
    Since `v0.36.13` the adjustment computes the system quantity and cost automatically instead of entering them by hand, accepts several items in one document, and posts the difference with a single sign (increase or decrease). The result: one adjustment document instead of several separate edits, and one balanced entry.
  </Accordion>
</AccordionGroup>

---

## Payroll and employees

<AccordionGroup>
  <Accordion title="What is the difference between gross and net in a payroll run?" icon="calculator">
    Gross is what the employee earns before deductions, and net is what is actually paid. Gross is posted as an expense, net as a liability that is settled, and the gap (deductions) as a separate liability remitted to the authorities. Recording net as the expense hides the deductions and makes the payroll statement unexplainable.
  </Accordion>
  <Accordion title="When do leave and end-of-service provisions apply?" icon="users">
    The leave provision charges the payroll expense monthly with an estimated liability for accumulated leave days. The end-of-service entitlement is recognized when it vests and posted as a liability that can be settled partly or fully through a linked payment voucher.

    Both are liabilities, not paid expenses, so do not mix them with cash.
  </Accordion>
  <Accordion title="How do I settle an employee advance?" icon="coins">
    An advance is a current asset, not an expense. Settle it one of three ways: a cash repayment, a deduction from salary through the payroll run, or a mixed settlement (part expensed against the service and part repaid in cash). Any settlement that leaves a balance in the advance account means a missing step.
  </Accordion>
  <Accordion title="Can I pay a payroll run before reviewing it?" icon="list-check">
    A payroll run passes three stages: preview, generate, post. Review the preview before generating — after posting it cannot be edited, and correction is a settlement run or a reversing entry. Adopt a "preview then double approval" policy in large organizations.
  </Accordion>
</AccordionGroup>

---

## Currencies and tax

<AccordionGroup>
  <Accordion title="Can I work with multiple currencies?" icon="coins">
    Yes. The base currency is YER by default, and USD, SAR, and others can be defined with exchange rates. A document is recorded in its own currency, the **base currency amount** is computed server-side at the exchange rate so the balance holds, and the main reports are shown in the base currency.

    Realized differences at settlement and unrealized differences at revaluation are posted to a separate account.
  </Accordion>
  <Accordion title="What is the difference between realized and unrealized?" icon="arrows-rotate">
    - **Realized** appears at settlement at a rate different from the invoice rate: the difference between what was paid and what was recorded.
    - **Unrealized** appears when an open balance is revalued at the period-end rate, without settlement.

    The first is final, and the second is reversed or updated in the next period when the rate changes. Mixing them distorts profit.
  </Accordion>
  <Accordion title="How do I switch tax jurisdiction?" icon="percent">
    From the tax settings, choose the jurisdiction (`SA`, `AE`, `EG`, `YE`). Changing it changes the default rate on tax types but **does not recalculate** posted documents. Set the new rate then start activity; correct old documents with adjustment entries if needed.
  </Accordion>
</AccordionGroup>

---

## Permissions and access

<AccordionGroup>
  <Accordion title="Who sees what?" icon="shield">
    - `module.view` means seeing **every** company document in the module.
    - `module.own` means seeing **only the user's own documents**.
    - `super_admin` and `admin` always see everything.

    The sidebar automatically hides any module you hold no access permission for, and buttons are hidden with their permissions. The details are in the permissions matrix: 56 permissions in 12 groups.
  </Accordion>
  <Accordion title="How do I copy a system role?" icon="users">
    From Settings ← Roles, press "copy" beside the role: a new role is created holding every permission of the original, and you edit it as you like. This is how you build a "purchase accountant" from `accountant` without touching the original that serves others.
  </Accordion>
  <Accordion title="Why did the delete button disappear?" icon="lock">
    Because you do not hold `module.delete`. Buttons are hidden with their permission, not disabled. And even when held, deletion applies in practice to drafts only: a posted document is not deleted, and an account with movements is not deleted.
  </Accordion>
  <Accordion title="I granted a permission and nothing appeared. Why?" icon="clock-rotate-left">
    Session permissions are read at sign-in. Ask the user to sign out and back in. Also confirm the permission was added to the **role** the user holds, not to another role.
  </Accordion>
  <Accordion title="Can a permission be granted to a specific user?" icon="key">
    No. Permissions are granted **to roles only**. There is no permission checkbox inside a user card. Granting goes through the role: add the user to a role that holds the permission, or copy a role, customize it, then reassign the user.
  </Accordion>
</AccordionGroup>

---

## Data and technology

<AccordionGroup>
  <Accordion title="Where is my data stored?" icon="database">
    - **Desktop with PostgreSQL**: on a shared server used by the company's devices — the recommended mode for real work.
    - **Browser mode**: a local PGlite database on your machine, suited to evaluation and trial, not a substitute for a shared server.

    The difference is fundamental: the first is seen by your team, the second is yours alone on this device.
  </Accordion>
  <Accordion title="Does Maghz run operations without my permission?" icon="robot">
    No. Every write (create, edit, delete, post) waits on a **confirmation card** showing a summary, and runs only when you press "Approve". The tools themselves are filtered by your permissions, and every successful write is recorded in the audit log.
  </Accordion>
  <Accordion title="Can I work without the internet?" icon="circle-check">
    Yes for daily accounting work: posting, printing, export, and reports run on a local database or a local network without internet. The exception is the **AI assistant** if its provider is cloud-based — it works offline only with a local provider such as Ollama.
  </Accordion>
  <Accordion title="How risky is demo data?" icon="triangle-exclamation">
    No risk in a demo company, and high risk in production: fake invoices mix with your real balances, and reports lose their meaning. Use it for training only, and create a clean company for real work.
  </Accordion>
  <Accordion title="Are reports updated in real time?" icon="chart-line">
    Yes. Every report queries the database when opened or when its filters change — no stale cached copies. The dashboard recomputes with every filter change, and a new posting appears the first time you reopen the report.
  </Accordion>
  <Accordion title="A report shows figures I do not expect. Where do I start?" icon="magnifying-glass">
    Three questions, in order:

    1. Is the date filter correct? Entries appear by entry date, not creation date.
    2. Are cancelled and draft statuses excluded as you expect? Reports usually exclude cancelled.
    3. Does your role impose "my documents only"?

    Most "the invoice is not visible" cases end at the third question.
  </Accordion>
</AccordionGroup>

```mermaid
flowchart TB
    Q["Question about an unexpected figure"] --> T["Check the period"]
    T --> H["Check the status filter: cancelled or draft"]
    H --> O["Check the own permission"]
    O --> OK{"Is the figure correct now?"}
    OK -->|"Yes"| D["Done — it was a filter"]
    OK -->|"No"| L["Check the entries posted in the period"]
    L --> S["Compare with the trial balance"]
```

<Tip>
When a figure in a report conflicts with a figure on a screen, the report wins — it reads posted entries directly, while the screen may show a value saved before the last edit.
</Tip>

---

## One last tip

Did you not find your question? Ask "Maghz" directly with `Ctrl + Shift + K` — it understands Arabic and can explain or navigate to any screen. If the question concerns a recurring error, the troubleshooting page is ordered by what you see on screen.

<CardGroup cols={2}>
  <Card title="Troubleshooting" icon="triangle-exclamation" href="/en/99-appendix/04-troubleshooting">
    When the question turns into a real problem needing step-by-step diagnosis.
  </Card>
  <Card title="Glossary" icon="list-check" href="/en/99-appendix/01-glossary">
    The definition of every term used in these answers, with its Arabic label.
  </Card>
  <Card title="Permissions matrix" icon="shield" href="/en/99-appendix/02-permissions-matrix">
    Who sees what, and why a button or menu disappears.
  </Card>
  <Card title="Quick start" icon="play" href="/en/02-getting-started/04-quick-start">
    First company, first invoice, first entry — in one path.
  </Card>
</CardGroup>

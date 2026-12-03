---
title: "Release History"
sidebarTitle: "Release History"
description: "How the system evolved from v0.15.18 to v0.36.16 — every change that touches behaviour you can see."
slug: "en/CHANGELOG"
language: "en"
group: "Video Scripts & Release History"
version: "0.36.17"
author: "Ahmed Almaghz"
created: 2026-09-20
---

# Release History

<Info>
**Why read this file?** Because a lot of "strange behaviour" is a feature added in a given release, or a bug fixed in the last one. Knowing what changed and when saves you a full diagnosis.
</Info>

- **Current version:** `v0.36.16`
- **Source of truth:** `package.json` — no number in any document overrides it
- **Versioning policy:** `MAJOR.MINOR.PATCH` — details at the end of this page

---

## v0.36.16 — AI agent hardening

<sub>2026-12-02</sub>

This release touches nothing on screen. It makes the AI assistant **trustworthy**: what it tells you before you approve an action now matches what it actually does, and a payment can no longer be applied twice.

| What improved | What you will notice |
|---|---|
| **Confirmation summary matches execution** | The figures in the approval card are the figures the invoice is created with — discount, tax, totals, units, and base-currency amounts |
| **Warnings appear before approval** | An unset tax rate, a skipped discount, or a price/unit mismatch is stated up front instead of surfacing after posting |
| **Payments cannot exceed the invoice** | The cap is enforced inside the transaction; a concurrent payment cannot over-apply the balance |
| **Re-applying the same payment is a no-op** | Retrying a payment no longer duplicates the applied amount |
| **Batch ordering with several parents** | Work that depends on two documents runs in the correct order instead of failing or racing |
| **Assistant restores its history reliably** | Reopening a conversation keeps the reasoning trail and the pending tool call intact |

<AccordionGroup>
  <Accordion title="Technical detail — what changed in the code" icon="code">
    **`summarizeDocLinesAsync`** now derives the confirmation summary from the same helpers the executor uses: `getInvoiceTaxConfig`, `computeHeaderDiscount`, and `resolveLineUnits`. It reports `subtotal`, `headerDisc`, `netSubtotal`, `vatRate`, `vatAmount`, `totalAmount`, `baseCurrencyAmount`, `unitFactor`, `baseQuantity`, `unitName`, plus the flags `priceMismatchNote`, `vatUnset`, and `discountSkipped`. The async path is covered for sales and purchase `create_invoice` and `create_and_post_*`; the synchronous `summarizeDocLines` still exists for callers that cannot await.

    **`applyPaymentToInvoice`** now carries `safeUserId`, writes `updated_by`, and returns `voucherId` with `amount_applied`; an already-linked `invoice_id` is a no-op. The cap is enforced inside `runTransaction` by a CTE that applies `COALESCE` with `$1 <= total` and filters `status NOT IN ('cancelled','paid')`, then checks `rowCount`.

    **`doomedSeqs`** resolves multi-parent `afterSeq` chains, including `{{ref}}/@ref` and `ref/seq` references, transitively; `wavePartition` handles multi-parent batches.

    **Reasoning persistence:** `thought_signature` is stored on `PendingToolCall.thoughtSignature` and persisted with `kind tool`, and `restoreHistorySync` became async — it rebuilds `memoryBlock` and `liveContext` under `deadlineOr` with `recoveryCount`, and `AiChatPage` awaits it.
  </Accordion>
</AccordionGroup>

---

## v0.36.15 — Stock adjustment: preview, print, draft autosave

<sub>2026-12-02</sub>

| Improvement | Detail |
|---|---|
| **Toolbar buttons** | Preview and Print on the page bar, on every line, at the bottom of the modal, and inside the preview |
| **Professional preview** | Header, items, system vs actual quantity, difference, cost, difference value, reason, and computed totals |
| **Safe printing** | Standalone HTML with `escapeHtml`, LTR/English labels, and totals — for the current adjustment or the list |
| **Draft autosave** | Written to `localStorage` under `maghzaccount-draft-stock-adjustment-new-<companyId>` with a `300ms` debounce, restored when the modal reopens, cleared after a successful save |
| **Cleaner screen** | Removed the redundant hint text under system quantity and cost price |

---

## v0.36.14 — Stock adjustment difference fixed

<sub>2026-12-02</sub>

<Warning>
**This fix explains an error that blocked any adjustment containing a shortage.** If you hit `difference: Too small: expected number to be >=0`, this is the cause and the cure.
</Warning>

`difference = actualQty - systemQty` — **negative means shortage, positive means surplus**. The schema was forcing `min(0)` on the difference, so every shortage was rejected. The constraint was removed from `difference` and `lines.*.difference`, while `systemQty`, `actualQty`, and `unitCost` stay non-negative. `round4` now rounds the difference to four decimals to avoid floating-point noise, and a regression test covers it.

---

## v0.36.13 — Stock adjustment screen rebuilt

<sub>2026-12-02</sub>

- **System quantity is automatic** — read from `stock` for the selected product and warehouse, and refreshed when either changes. No record means `0`.
- **Cost price is automatic** — from `stock.costPrice`, then `products.costPrice`. Both fields are `readOnly`.
- **The difference is computed** — you enter the actual quantity only.
- **Multiple items per adjustment** — one document for a whole shelf, with a reason per line and a single warehouse for the document.
- **Professional summary** — total system, total actual, net difference, surplus value, shortage value, and net difference value.

---

## v0.36.12 / v0.36.11 / v0.36.10 — General ledger query fixed

<sub>2026-12-01</sub>

Three consecutive attempts at the same defect: the ledger query ended with `ORDER BY created_at` after a `UNION`, where `created_at` is not part of the output. The final fix landed in `v0.36.12`. If the ledger report returns nothing while the account clearly has posted entries, you were on one of these builds.

---

## v0.36.8 / v0.36.9 — Line-level discount and tax removed

<sub>2026-12-01</sub>

<Note>
**A fundamental change to the data model.** Discount and tax now live on the **invoice header only**, not on the line. Migration `0007` was applied to the production database and the `no-per-line-discount` rule is enforced.
</Note>

The reason: more precise tax reporting, simpler entries, and compatibility with e-invoicing requirements. Quotations, sales returns, purchase returns, and purchase orders are unchanged.

---

## v0.36.4 — Detailed reports, paper reference, general ledger

<sub>2026-11-29</sub>

- **`reference` field** — the paper reference on a document, independent of the internal document number.
- **`DynamicTable`** — one shared table header for every table: show/hide columns, per-column filtering, sorting, and saved preferences in `localStorage`.
- **New detailed reports** — journal entries, vouchers, cash boxes, purchases, sales, and inventory.

---

## v0.26.11 — Products, fixed assets, accounting periods

<sub>2026-10-04</sub>

- Fixed product saving (14 → 19 columns).
- **Fixed assets under IAS 16** — depreciation, revaluation, and disposal.
- **Accounting periods** — closing a period blocks posting into it.

---

## v0.25.12 — Silent desktop update

<sub>2026-09-24</sub>

The desktop build checks for updates, downloads them in the background, and installs them on restart — with no user action.

---

## v0.23.0 — Full database and onboarding languages

<sub>2026-09-22</sub>

- A complete database schema (72 tables).
- A multilingual first-run setup wizard.

---

## v0.21.1 — Ten worked examples and governance

<sub>2026-09-20</sub>

Three batches: (a) governance, period closing, and tax; (b) valuation, FX differences, and tax jurisdictions; then the follow-up on assets and the English scripts. The [worked examples](/en/Examples/index) were added.

---

## v0.15.18 — The earlier documented baseline

The release the first edition of this guide was built on. The current documentation has been fully rewritten against `v0.36.16` — numbers, screenshots, and paths.

<Warning>
**If you are reading an older document that says "v0.15.6" or "v0.15.18"**, it is behind the product. The approved state is what is in this file and in `package.json`.
</Warning>

---

## Versioning policy

```mermaid
flowchart LR
    A["MAJOR — breaking change"] --> B["MINOR — new feature"]
    B --> C["PATCH — fix"]
```

| Part | When it goes up | Example |
|---|---|---|
| **MAJOR** | A change that breaks compatibility (schema, API) | `1.0.0` |
| **MINOR** | A new feature compatible with what came before | `0.36.0` |
| **PATCH** | A bug fix with no new feature | `0.36.16` |

<Note>
**Documentation rule:** every application release that changes user-visible behaviour **requires** an entry here. If this file and the code disagree, the code is correct — report the difference.
</Note>

---

## How to read a release note

| What you are looking for | Where to find it |
|---|---|
| **A new feature that needs explaining** | Its own section in the guide — the log only mentions it in passing |
| **An interface error** | Search this log for the error first; it may already be fixed |
| **A change to an old way of working** | Read `v0.36.8/9` (discount and tax) and `v0.36.13/14` (adjustments) carefully |
| **When a feature was added** | Search the headings by keyword; headings describe the change, not its number |

---

<CardGroup cols={2}>
  <Card title="Dashboard" icon="chart-line" href="/en/14-reports/01-dashboard">
    The latest additions to indicators and charts.
  </Card>
  <Card title="Inventory" icon="warehouse" href="/en/07-inventory/index">
    The adjustments that changed in v0.36.13–v0.36.15.
  </Card>
  <Card title="AI assistant" icon="robot" href="/en/15-ai-assistant/index">
    What the approval card shows before the agent acts — hardened in v0.36.16.
  </Card>
  <Card title="Documentation conventions" icon="list-check" href="/en/CONVENTIONS">
    The terminology and fixed numbers this page is checked against.
  </Card>
</CardGroup>

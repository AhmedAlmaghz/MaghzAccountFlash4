# Analytics Views — Phase 0 Audit

> Baseline: MaghzERP 0.51.4 · migrations `0000_init` … `0018_soft_delete_documents` · PostgreSQL-only (Drizzle schema in `src/core/database/schema/`).

Purpose: lock the facts the views work (Phases 1–4) will be built on, so no view invents a column, a status, or a relationship that the code does not actually have.

---

## 1. Index audit (2026-12-14)

`0000_init.sql` (48 indexes) covers audit/AI/settings tables well, but the hot transactional paths are almost unindexed:

| Table | Existing | Missing (to add in `0019`, all `IF NOT EXISTS`) |
|---|---|---|
| `sales_invoices` | partial POS, attachments, soft-delete partial (0018) | `(company_id, date)`, `(company_id, customer_id, date)`, `(company_id, status, date)` |
| `purchase_invoices` | soft-delete partial (0018) only | `(company_id, date)`, `(company_id, supplier_id, date)`, `(company_id, status, date)` |
| `sales/purchase_invoice_lines`, returns/quotation/PO lines | PK only (FKs exist, no indexes) | `(invoice_id)`, `(product_id)` per lines table |
| `journal_entries` | `(company_id, account_id)` | `(company_id, transaction_id)`, `(account_id, company_id)` |
| `transactions` | soft-delete partial (0018) | `(company_id, date)` |
| `stock_movements` | none beyond PK/FKs | `(company_id, product_id, created_at)`, `(company_id, warehouse_id, created_at)` |
| `receipt/payment_vouchers` | `(company_id, invoice_id)` partial + 0018 | `(company_id, customer_id/supplier_id, date)` |
| `accounts/payroll_lines/attendance` | — | `(company_id, parent_id)` accounts; `(payroll_run_id)`, `(employee_id)` payroll/attendance |

## 2. Status semantics (canonical flags for the views)

Every detail view will expose `is_deleted`, `is_cancelled`, `is_draft`, `is_posted` derived from these real lifecycles (free-`varchar` columns — no enums in DB):

| Document | Lifecycle (evidenced in module APIs) |
|---|---|
| Sales/Purchase **invoices** | `draft → posted → partially_paid / paid`; `cancelled`. Cash-vs-credit is the separate `payment_type` column, **not** the status. AR/AP definition already canonical in `sales/api.ts:494` / `purchases/api.ts:657`: `status IN ('posted','partially_paid','paid') AND payment_type<>'cash'` (paid ones contribute 0 outstanding). |
| **Returns** (sales/purchase) | `draft → posted`; `cancelled`. Money effects only when `posted` (customer/supplier balance recompute in both APIs). |
| **Quotations** | `draft, sent, accepted, rejected, converted` (convertible = draft/sent/accepted). |
| **Purchase orders** | `draft, confirmed, invoiced, cancelled`. |
| **Transactions (GL)** | `draft, posted, cancelled`. |
| **Receipt/payment vouchers** | `draft → posted` (effects when `posted`); `cancelled` flag retained for forward-compat. |
| **Work orders / transfers / adjustments** | WO: `planned, in_progress, completed, cancelled`. Transfers: `pending, completed, cancelled`. Adjustments: free varchar, default `draft`. |
| **Payroll runs / EOS** | Runs: `draft, posted` (unique partial index in 0000). EOS: `draft, approved, paid`. |
| **CRM** | Leads: `new, contacted, qualified, converted, lost`. Opportunities: stages `new…won/lost`. |

**Phase-1 rule adopted:** detail views = all rows + flags. *Financial* aggregates (AR/AP aging, VAT, ledgers, monthly summaries) use the module-canonical posted sets above. Note the pre-existing inconsistency this resolves: several live reports filter only `status<>'cancelled'` (drafts included) — views will expose `is_draft` so screens can choose explicitly, and the explorer default for money measures will be posted-based.

## 3. Soft-delete visibility permission — reuse, don't invent

The deleted-documents register (`DeletedDocumentsPage.tsx:50`) gates on **`settings.audit_log` OR `settings.edit`** — there is no `reports.*deleted*` permission in `modules/auth/types.ts` (only `reports.view/export/custom`). **Decision:** `analytics.query includeDeleted=true` requires `settings.audit_log || settings.edit`; `includeCancelled` needs only the view's domain `*.view` permission. No new permission in v1.

## 4. Cash-box balance — stored ≠ computed (Phase-0 trap found)

`cash_boxes.current_balance` is updated **only** by manual settings CRUD (`src/core/api.ts:385`, mirrored in `electron/dbHandler.js:2699`). Nothing in voucher/POS/invoice posting maintains it (`journalEntryGenerator.ts:229` only reads the box's GL `account_id`); there is no opening-balance column.

Implications locked for Phase 2:
- `v_cash_boxes_full` exposes the **stored** balance as-is.
- `v_cash_box_movements` exposes **flows** (posted receipt/payment vouchers + POS payments) per period.
- The two will not reconcile by construction; the catalog/UI must say so ("الرصيد المخزن يدوي — الحركات محسوبة من السندات"). Do **not** fabricate a reconciliation.

## 5. Journal ↔ document link is textual

There is no `source_type/source_id` on `transactions`. Posting writes `transactions.reference = invoice_number` (and `<number>-COGS`, `ADJ-<id>`, `<voucher>-FX`, …) — `journalEntryGenerator.ts:326,337,513,572,774,940,973,1006`. Views aggregate journal totals `GROUP BY (company_id, reference)` with LEFT JOINs; the phase-5 fix (proper FK columns) stays optional/separate.

## 6. `pgView` spike — decision: SQL is the source of truth

Experiment run and fully reverted (working tree clean afterwards):
- A manual `pgView('v_spike_sales', {...}).as(sql\`…\`)` **type-checks** (`tsc --ignoreConfig … viewsSpike.ts` → exit 0).
- `drizzle-kit generate` (via `drizzle.check.config.ts`, out `.drizzle-drift-check`) **fails non-interactively** with `Interactive prompts require a TTY` / `promptNamedWithSchemasConflict` — the committed snapshots (`meta/0000` + a stray `0010`) lag the hand-written additive migrations, so generate is not a usable gate in this repo today.
- `npm run db:check` (`drizzle-kit check`) passes on baseline: “Everything's fine”.

**Decision:** views live in hand-written idempotent SQL migrations (existing repo convention); TypeScript gets plain row-type interfaces + the analytics catalog — `pgView` definitions are **not** exported from `schema/index.ts` (which drizzle-kit consumes), avoiding duplicate-generation conflicts.

## 7. `tax_periods` — pre-existing schema drift (close in Phase 1)

Table exists in `0000_init.sql:1156-1169` (`country_code, period_type, start/end_date, status IN ('open','closed','filed'), filed_at`) with indexes at lines 1441/1456, and is read via raw SQL (tax tools / year-end checks), but has **no Drizzle `pgTable`** exported from `schema/index.ts`. Phase 1 will add the matching `taxPeriods` definition (schema-only change; the SQL already ships in the baseline) and expose `v_tax_periods_full`.

## 8. Migration mechanics (3 registration points per new file)

1. `drizzle/NNNN_name.sql` — idempotent, `--> statement-breakpoint` separated (Electron `migrationRunner.js` replays by numeric prefix, tracked in `app_schema_migrations`).
2. `drizzle/meta/_journal.json` — entry `{idx, tag, when, breakpoints:true}` + exact file list in `drizzle/migrations.test.ts:32-53` (test asserts order/length equality).
3. `src/core/database/adapters/pgliteAdapter.ts` — `?raw` import + `MIGRATIONS` entry (lines 102-155 pattern), otherwise browser/PGlite DBs never get the views.

Also: `CREATE OR REPLACE VIEW` cannot rename/retype/reorder existing columns — Phase-1 columns are append-only by discipline; breaking changes ship as new view names.

## 9. Go / No-Go for Phase 1

**GO.** All Phase-0 questions answered with code evidence; no blocking unknowns. Phase 1 = `0019_analytics_views.sql` (detail views all domains + missing indexes + `taxPeriods` schema) followed by `0020` (aggregates + `saved_analytics_queries`), using the §2 flag semantics and §3 permission rule.

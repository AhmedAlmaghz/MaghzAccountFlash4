---
title: "Release History"
sidebarTitle: "Release History"
description: "How the system evolved from v0.15.18 to v0.51.2 — every change that touches behaviour you can see."
slug: "en/CHANGELOG"
language: "en"
group: "Video Scripts & Release History"
version: "0.51.2"
author: "Ahmed Almaghz"
created: 2026-09-20
---

# Release History

<Info>
**Why read this file?** Because a lot of "strange behaviour" is a feature added in a given release, or a bug fixed in the last one. Knowing what changed and when saves you a full diagnosis.
</Info>

- **Current version:** `v0.51.2`
- **Source of truth:** `package.json` — no number in any document overrides it
- **Versioning policy:** `MAJOR.MINOR.PATCH` — details at the end of this page

---

## v0.51.2 — Password-policy unification, shared reference reads, last-price repairs

<sub>2026-12-14</sub>

- **One correct password policy everywhere:** messages claimed "8 characters" while every layer enforced 12, and Arabic-Indic digits never counted as digits. A single canonical rule (12+ chars with a letter and a digit — Latin or Arabic) now backs the server validator, all forms and the onboarding wizard, with a live checklist under password fields and every stale 6/8-char message corrected.
- **Shared reference data visible to everyone:** customers/suppliers vanished for new users because balance JOINs demanded unrelated modules' view rights. Catalog reads are now authorized at the endpoint, load failures surface as toasts instead of silent empties, and renaming/deleting a role with assigned users is refused instead of silently severing their permissions.
- **Clearer cross-device AI keys:** provider/model settings were always shared via the database; only the device-encrypted key differs. The blocked chat state now distinguishes "no key" from "key saved on another device — paste once here", and the foreign-envelope warning renders on desktop too (it was trapped in the browser-only block).
- **Last-transaction pricing repaired** (sales, purchases, AI): diagnosed live against a real schema — draft-tier fallback when no posted history exists, dedicated endpoint-gated RPCs bypassing raw-channel rejections, price resolution timed after the line's unit is known, and catalog-copied prices in AI tools overridden by the party's last price with a card note.

## v0.51.1 — Users & permissions overhaul: complete catalogue, aligned gates, hardened sessions

<sub>2026-12-14</sub>

- **Ungrantable permissions fixed:** `inventory.post`, `purchases.post`, `hr.post`, `settings.create` and `settings.delete` were enforced in the server and UI but absent from the permission catalogue — no custom role could ever hold them. They join the catalogue and role matrix now (dead `pos.edit`/`pos.delete` removed), guarded by a new parity test that fails on any future drift.
- **One canonical role matrix:** identical fallback/seed lists across the renderer store, the Electron main process and the PGlite seed (manager gains HR/CRM and posting rights, accountant stock/purchase posting, sales rep POS, viewer POS view); the desktop seed now also creates the four English-named system roles instead of silently relying on fallbacks.
- **Server gates aligned with the UI:** user management requires `settings.users`, role management `settings.roles`, audit logs `settings.audit_log` (plain `settings.view` previously sufficed over IPC, bypassing the page gate), and connection-vault mutations require `settings.edit` for live sessions — with a view-only mode in the settings page.
- **Hardened sessions:** admin switch-user impersonation is always security-audited, session refresh reads the role's current permissions and kills deactivated accounts immediately, and the service context resolves effective permissions (including fallbacks) instead of the raw snapshot.
- **Better UX:** the user form's role dropdown is now DB-driven (custom roles are finally assignable), and permission-group labels follow the UI language.

## v0.51.0 — Smart auto-pricing: the party's last transacted price on item selection

<sub>2026-12-14</sub>

- **Last actual price fills itself in:** picking a product on a sales or purchase document (and quotations, returns, purchase orders) now pulls the most recent price transacted with the selected customer or supplier for that product — posted documents only — correctly converted across units and currencies, preferring same-unit history. First-ever transaction falls back to the product card default (`salePrice` / `costPrice`).
- **Smarter editing:** switching customer/supplier or unit re-prices only untouched lines, a hint under the line shows the price source and date, and prices typed by the user or loaded from a saved document are never overwritten. POS patches the cart line to the customer's last price without slowing the tap.
- **In AI tools:** unit price became optional — the model only sends prices the user actually stated, and the server fills the rest from the trusted chain (party's last price → unit catalog price → product card default), with approval cards showing exactly the totals that will execute.

## v0.50.1 — Backup restore repaired; AI provider host allow-list abolished

<sub>2026-12-13</sub>

- **Backup restore works again:** the `ai_usage_log_user_id_fkey` failure on restore came from the usage ledger's `user_id` missing from the user-reference remap — dangling ids are now re-attributed to the restoring user like every other reference (an automated audit of all migrations confirmed it was the only missing column). `ai_job_item_deps` (batch DAG edges, migration 0015) also joins the backup plan after being absent since its creation — restores no longer silently lose batch dependency edges.
- **The AI provider host allow-list is gone for good:** the "provider not allowed" rejection that blocked legitimate endpoints is removed from both transports — any base URL the user types now connects directly (https, with http only for loopback/private/LAN model servers). Gates pin the absence so the list cannot silently return.

## v0.50.0 — Complete freedom to choose any AI provider and model

<sub>2026-12-13</sub>

- **Five new providers:** Claude (Anthropic), DeepSeek, Mistral, Together and xAI join Gemini, OpenAI, OpenRouter, Groq, Ollama and Custom — all over the unified transport, each with a verified-live direct API-key creation page linked next to the key fields (primary and fallback), resolved from the current base-URL host.
- **Model restrictions abolished entirely:** no more per-provider name regexes, blocklists or "never existed" ghost gates on any path — save and test accept whatever model name the user types, and the provider itself (via the real test-connection ping) is the only validator. Switching providers no longer touches the model field, and fetching the live model catalog only offers suggestions without ever overwriting the user's choice.
- Quick presets are now optional shortcuts that merely prefill the base URL — URL, model and key are fully free-form (the SSRF host allow-list against key exfiltration remains, extended to the new providers; self-hosted hosts join via `AI_ALLOWED_HOSTS`).

## v0.49.0 — Scheduled automatic backups + one-click Google Drive linking

<sub>2026-12-13</sub>

- **Full backup scheduling:** daily at a chosen time, weekly on a chosen day, or every N hours — to this device (OPFS) and Google Drive together, with retention pruning and optional encryption under an app-managed key generated once and revealed to the user a single time. The scheduler runs while the app is open, catches up slots missed while it was closed, and records failures in the page instead of interrupting work. Legacy daily settings migrate automatically.
- **Google Drive done professionally:** on desktop, the official installed-app OAuth flow (PKCE + loopback through the system browser) — one "Sign in with Google" click links the account, tokens live in the OS-keychain vault and renew silently so scheduled backups run unattended. Scope is `drive.file` only, with resumable chunked uploads for large envelopes. On web, silent renewal and the linked account's email. The OAuth client ID is a one-time admin setup (`GOOGLE_DRIVE_CLIENT_ID` at build time or the advanced per-company field) — end users only sign in.
- **Rebuilt backup page:** status with next-run preview, last schedule error surfacing, and automatic unlocking of scheduled encrypted backups on restore (same device).

## v0.48.0 — Multi-user hardening: atomic year-reset numbering, completed optimistic concurrency, precise AI inputs

<sub>2026-12-12</sub>

- **Year-reset numbering works (migration 0017):** `year_reset` sequences restart their counter at `starting_number` when the calendar year flips, decided inside the same atomic allocator UPDATE (`period_year`) — previously only the prefix year changed while the counter kept climbing. The peek preview's off-by-one-step bug is fixed, partial unique indexes cover the four codes 0005 missed (products, employees, stock adjustments, warehouse transfers), and a `version` column guards sequence-config edits so two admins cannot clobber each other.
- **Optimistic concurrency completed on every path:** sales invoice/quotation/return on the web engine checked `doc_version` outside the transaction then wrote anyway (TOCTOU letting two editors overwrite each other) — now an in-transaction `FOR UPDATE` guard. Purchase invoice/order/return had no protection at all — they now carry `docVersion` from the mappers through the APIs (both transports) into the editors, and purchase-invoice creation retries with a fresh number on a 23505 conflict, sales parity.
- **AI inputs are sanitized and validated precisely:** the number parser disambiguates decimal commas (`12,5` = 12.5, previously 125), supports accounting-parentheses negatives and Arabic separators; dates are validated against the real calendar so `2026-02-31` never reaches PostgreSQL; sanitization deep-walks every nesting level with key-family rules (dates, amounts, booleans — closing the `Boolean('false') === true` trap); the validator accepts Arabic-Indic numbers and enforces declared schema bounds.

## v0.47.3 — Onboarding seeding terminates: boot probe + fresh-seed transaction integrity

<sub>2026-12-12</sub>

Two live defects made local PostgreSQL onboarding loop forever:

- **Fresh-seed transaction integrity (`seedInitialData`):** six `INSERT … SELECT … WHERE NOT EXISTS` statements reused bare text parameters in both the target list and the subquery, so PostgreSQL threw `inconsistent types deduced for parameter` and rolled everything back. Converted to `VALUES … ON CONFLICT DO NOTHING`. Soft steps (activity log, `created_by` backfills) now run inside a SAVEPOINT, so a soft failure can no longer abort the transaction and silently turn COMMIT into ROLLBACK while reporting success.
- **Boot gate (`main.tsx`):** wizard-vs-login was decided solely by the persisted local `completed` flag, so a populated database with the flag false showed the wizard forever (re-seeding no-ops). The splash now probes `hasCompany()` once (requiring explicit `success && exists=true`) using a neutral loading screen meanwhile. The finish step no longer repoints the pool without a pasted URL held in memory (persisted defaults previously synthesized an empty database).

Verified end-to-end on a throwaway PostgreSQL database (real migrations + real seeder source, independent-connection persistence check) and pinned by static regression gates.

## v0.47.2 — Re-audit remediation: save parity, status-based transients, kill-switch parity

<sub>2026-12-12</sub>

Post-release re-audit fixes across Phases 23–26:

- **Browser save-config parity with desktop:** validate-first (budget + key shape checked before any write — a bad budget previously persisted other fields then errored), keys trimmed before encryption, `apiKey: ''` clears the stored key.
- **Dead preset removed:** the `typesafe` chat preset is gone from the provider grid (its host serves `/v1/systemone` for JEV, not `/chat/completions` — every chat call 404'd); JEV keeps its dedicated card.
- **Status-based transient classification:** quota/overload (429/500/502/503/524/529) classified by HTTP status via the shared core in complete AND stream paths on both transports, with the honest Arabic messages — no longer regex-on-prose luck.
- **Kill-switch parity:** `ai.enabled=false` gates the desktop JEV proxy, and JEV honors both master switches at its single config source — JEV traffic no longer flows while the assistant is administratively off.
- **Streamed usage rescue:** usage-only chunks are emitted even without a following finish_reason chunk, so streamed turns meter correctly.
- **Negation articles** (`دون الترحيل` / `من دون ترحيل`) veto posting intent; test blind spots closed (executor post-gate quartet, batch twin path, streaming truncation/usage pins).

## v0.47.1 — Onboarding seeding loop fix + provider calling hardening

<sub>2026-12-10</sub>

The onboarding wizard seeded forever on local PostgreSQL: a deleted equity-group insert left an empty query and an undefined `equityRes` reference in `seedInitialData`, so every fresh-database seed crashed, rolled back, and retried identically. Fixed (insert restored, seeded admin username corrected to `admin`, update-config no longer repoints the pool to a synthesized empty database, setup-locked recovery valve, demo lines no longer duplicated) with a static regression gate.

Provider calling hardened in both transports via the shared policy core: preset switching sets the preset's catalog model and empty models resolve per-host (no more global-Gemini default on foreign hosts); a shared body builder adapts reasoning models (`max_completion_tokens`, no temperature); streamed usage captured from the choices-empty final chunk; `finish_reason: 'length'` disclosed on text answers; desktop save/test validate ghost models validate-first; test-connection permission unified and capped at 1 token; foreign key envelopes reported honestly; live `GET /models` catalog in settings.

## v0.47.0 — No posting by default: posting requires an explicit request

<sub>2026-12-10</sub>

Product directive: **no agent command may post anything unless the user explicitly asked to post in that command.** Everything the agent creates now lands as a draft; posting is opt-in per request phrase ("رحّلها"، "اعتمدها"، "نفّذ القيد"):

- **Deterministic gate (`engine/postGate.ts`):** the engine stamps the intent from the user's own text at send time (negation-aware Arabic detector — "بدون ترحيل" always vetoes; cash wording is not posting intent). The model cannot set or widen it.
- **Three walls:** tool calls to post before any confirmation card (including whole batches carrying posting items); the executor re-checks on every path and force-downgrades posted-status creates to draft; the batch client refuses posting items at enqueue.
- **Persisted intent (migration 0016):** `post_requested` on the batch row — the worker gates from the row (legacy NULL = false), appends re-read the header (stricter-wins), and resume refuses legacy batches still carrying posting items.
- **Voucher and stock-adjustment creates land as drafts** (allocation/JE/balances happen only at `post_*`); prompt rule 57 mirrors the behavior: drafts first, then the agent offers to post.

## v0.46.0 — AI job-queue restructure: one shared core, draft protocol, no silent loss

<sub>2026-12-10</sub>

The batch queue previously existed as two hand-mirrored implementations (desktop PostgreSQL vs web PGlite) that had silently drifted: desktop still rejected batches over 500 items ("enqueue in chunks") while web accepted them, web's claim gate wedged forever, and long lists were truncated by the model output ceiling and forgotten. This release makes one batch under one approval structurally real:

- **Single queue core (`api/_lib/batchQueueCore.js`):** every `ai_job_*` statement lives in one runtime-neutral module executed identically by both transports (desktop pg transactions; web via the core's compensation path). ~660 duplicated lines per transport deleted; `build.files` ships the core into the asar; the PGlite integration suite runs the real SQL.
- **Draft protocol for long lists:** `ai.plan_batch` (expectedCount = the user's declared total) → repeated `ai.append_batch` (≤40 items/call, same batch) → `ai.commit_batch` (one approval; the card renders the full persisted plan). Truncated tool calls are detected and refused with chunked re-emission instructions instead of silently dropping the remainder.
- **Proven completeness:** expected vs staged is compared at commit, in the outcome, in the task ledger, and on the progress card (`shortBy`); truncated lists can no longer be claimed complete.
- **No duplicates on re-entry:** batches stamp `request_hash`; the worker skips exact twins from the same original request (`DUPLICATE_DONE`), and voucher creation arbitrates via a real `ON CONFLICT` unique index.
- **Materialized dependency edges (migration 0015):** multi-producer `{{ref}}` graphs gate claims and failure cascades correctly on every transport; approved-but-never-claimed (`pending`) and staged `draft` batches are surfaced for resumption instead of forgotten.
- **Parity repairs found in the same audit:** desktop session saves honor `appendOnly` (transcripts were truncated to the tail), desktop failover uses the shared plan shape (was a TypeError), the task ledger is per-item (60 invoices no longer collapse into one row), and approve→resume loops are bounded by a global iteration budget.

## v0.45.2 — Full CI green: fourteen GitHub test-failure fixes

<sub>2026-12-09</sub>

Fixes for real defects surfaced by CI runs after enabling it on the dev branch:

- **Discount posting:** discounted invoice entries now balance — gross is net + header discount (the stored semantics), in both sales and purchases.
- **Customer/supplier creation:** no crash when validation data is absent; **AI batches:** unknown refs resolve (or fail honestly) at run time instead of rejecting enqueue.
- **Asset paging:** moved to the `count LEFT JOIN LATERAL` pattern so totals survive empty pages.
- **Backup plan:** the two missing live tables (`stock_adjustment_lines`, `ai_usage_log`) added to both mirrored copies; migration errors name the failing statement in the contracted format.
- **Gates/tests:** Electron tests discovered by default `npm test`, CI enabled on `NewWind-dev`, explicit budgets for heavy staging tests.

## v0.45.1 — Desktop startup crash fix

<sub>2026-12-09</sub>

Hotfix: the v0.45.0 desktop build stopped at startup with `ERR_MODULE_NOT_FOUND` because the main-process AI handler imported the provider policy module from `src/` — a location the Electron packager never ships into `app.asar`.

- The single-source policy module (`providerPolicy.js`) moved to `api/_lib/` beside the other explicitly packed shared modules; the legacy renderer import path keeps working through a re-export shim.
- The file is listed in `build.files`, and the packaging gate now stages and really imports it in the packed layout — the exact import that was missing in production.
- The locally built package was verified by listing `app.asar` contents before release.

## v0.45.0 — RPC migration for pre-write reads

<sub>2026-12-09</sub>

The read-only probes that gate writes also moved to typed RPC channels, while the writes and journals themselves stay on the guarded transaction channel:

- **Close paths:** closing-journal (CLS) existence, prior-close legs and references for the delta re-close, annual-period status, and the closed-annual id lookup for reopening.
- **Asset paths:** journal reference probes (capitalization/reversal/disposal), capitalization legs for the delete reversal, and current-row reads on update/dispose via the existing channel.
- **Period gate:** now always reads via RPC on desktop, even when a posting adapter is threaded through — no silent raw fallback.
- **Measured:** desktop-reachable raw SQL down to 382 (from 415 when the RPC tranches began).

## v0.44.0 — RPC migration for asset and period reads

<sub>2026-12-08</sub>

Completion of the read-layer migration to typed RPC channels (company from the user session in the main process; no SQL leaves the renderer on desktop):

- **Asset reads:** whole-register summary, reconciliation and forecast (tranche 1), then list, paginated register and depreciation-preview rows (tranche 2).
- **Close checklist:** the five aggregates behind `accounting.closeChecklistCore/Assets`, with pending-depreciation math shared renderer-side.
- **Period reads:** fiscal-year start, covering periods for the posting gate, period list, close-preview rows and sequencing guards — with the fallback text itself shrinking as the guards were unified.
- **Quality gates:** the RPC reachability probes now call through the owning API object, and desktop-reachable raw SQL fell from 415 to 393.

## v0.43.0 — Fixed-asset, year-end and tax hardening

<sub>2026-12-08</sub>

A full accounting review of fixed assets, year-end close, accounting periods and taxes:

- **Assets:** declining-balance now finishes inside the useful life (switch to straight-line), depreciation is caught up to the disposal date before gain/loss, deleting an asset reverses its capitalization atomically, previews before depreciation runs and disposals, register-to-control-account reconciliation, and whole-register totals instead of the visible page.
- **Periods & close:** any closed covering period locks the date (an open sub-period can no longer bypass a closed year), contra balances flip instead of emitting negative legs, re-closing after a reopen posts a delta-only entry, and a readiness checklist blocks incomplete closes.
- **Tax:** historical rates (Saudi 5% before Jul 2020), sequential period closing, a settlement (netting) journal at filing that leaves the net payable or carried forward, statutory due dates per country with overdue alerts, and one-click year period generation.
- **Platform:** asset-register reads (summary, reconciliation, forecast rows) moved to a full typed-RPC `assets.*` surface.

## v0.37.2 — Filters say what they actually cover

<sub>2026-12-06</sub>

A follow-up. The four list screens show one page of a server-fetched result, but the filter row
under the headers operated on the current page only — while the pager beside it displayed the
overall total. So someone typing a reference into the "Reference" column sees three rows, next to a
pager reading 240, with nothing to indicate the two numbers answer different questions.

| Before | After |
|---|---|
| A filter showing 3 rows beside a pager claiming 240 | An explicit notice: filters cover the current page only |
| No visual difference between page filtering and global search | The filter box reads "this page"; the search at the top covers everything |

<AccordionGroup>
  <Accordion title="Technical detail — why the filters were not disabled" icon="code">

The easy option was removing filters from these screens, since narrowing 25 of 240 rows is of
limited use. But that refuses a real request: an accountant reading a page wants to narrow it —
"show me the bank vouchers on this page". The problem was never the filter existing, it was the
filter pretending to be a global search.

So `DynamicTable` gained a `serverPaginated` prop. When enabled:
- the filter box reads "this page" instead of the generic "filter"
- a single notice appears when the first filter becomes active, stating the boundary and pointing
  at the search box at the top of the screen
- filtering and sorting work exactly as before — nothing was disabled

When the prop is off (a table that owns its full dataset) behaviour is unchanged: the filter covers
everything and no notice appears. The contrast between the two states is what gives the notice
meaning.

**The guard:** five tests. The two that matter: the notice appears when a filter is active, and it
does **not** appear when the table owns its full dataset — otherwise the notice becomes permanent
noise and loses its value. Both were proven to fail with the fix neutralised and pass with it in
place.

  </Accordion>
</AccordionGroup>

## v0.37.1 — Search finds what it says it finds

<sub>2026-12-06</sub>

A follow-up to the previous release. Showing the reference and notes columns made it clear the
search across all four screens never reached them — and the defect was deeper than that: in receipt
and payment vouchers the search **could not find a voucher number at all**, while the search box
placeholder stated "voucher number / party".

| What happened | Why |
|---|---|
| Typing an existing voucher number returned nothing | The Electron path searched the party name only |
| The same search returned different rows | The renderer fallback searched number and party together |
| The reference was never searched | It was absent from both paths |

<AccordionGroup>
  <Accordion title="Technical detail — two paths, two different answers" icon="code">

**Root cause:** each screen has two paths that execute a search — `registerRpc` in the main
process (what actually runs on desktop) and a fallback in `api.ts` used when IPC is unavailable.
The two had diverged:

```
dbHandler.js  →  AND ($4 IS NULL OR c.name ILIKE $4)                      ← party name only
api.ts        →  (rv.voucher_number ILIKE $4 OR c.name ILIKE $4)          ← both
```

Nothing compared the two implementations, so nobody noticed. That is what makes it a silent
failure: the UI promises something, the real path does something else, and nothing errors.

**Now:** both paths search three fields — document number, party name, reference — across all four
screens. The placeholder names all three, so it no longer promises what it does not do.

**The guard:** `voucherSearch.test.ts` executes the real statement extracted from `dbHandler.js`
against PGlite with real rows, and verifies that voucher number, reference and party name each find
their rows — and that `total_count` reflects the filtered set rather than the table, otherwise the
pager would claim two pages for one row. Proven to fail 3/3 on the pre-fix code and pass 9/9 after.

**On writing that test:** extracting SQL from a 500 KB file went through two real mistakes before
it was correct. First, the RPC name also appears in a section comment, so the search window slid
into the *next* handler and validated someone else's SQL. Second, handlers build SQL two ways —
`sql: \`…\`` inside an object, and `const sql = \`…\`` when the predicate is assembled — and
matching only the former skips every handler of the latter kind. The extractor handles both and
throws loudly if it captures foreign code.

  </Accordion>
</AccordionGroup>

## v0.37.0 — Reference and notes are visible in voucher and invoice lists

<sub>2026-12-06</sub>

Both fields have been saved all along, and they appear on the editor screen — then vanish when you
return to the list. So an accountant types the reference and the note, saves successfully, and then
finds no trace of either while reviewing documents one by one: exactly the moment they are needed.

| What you saw | What you see now |
|---|---|
| Reference and notes on the editor only | Two columns in the list, across all four screens |
| Reviewing meant opening each document | Review by scanning; open a document only when needed |
| Excel/PDF exports omitted both | Exports include them, so statements are auditable |
| A long note broke the row height | One truncated line; the full text on hover |

<AccordionGroup>
  <Accordion title="Technical detail — what changed, and what did not" icon="code">

**The four screens:** receipt vouchers, payment vouchers, sales invoices, purchase invoices.

**Why were they hidden?** This was not missing data. I checked the live database directly: all four
columns exist (`reference` from migration `0009_paper_reference`, `notes` from `0000_init`), and
the list queries select `rv.*` / `i.*` — meaning the value reached the browser and was simply never
rendered. The defect was in the presentation layer alone.

**One shared component instead of four copies.** `TruncatedText` handles the single problem that
would otherwise have been written four times: notes are unbounded free text. Rendered raw it either
blows the row height open, or collapses to nothing when empty — and both break the vertical rhythm
a list of documents depends on for scanning. The four rules:

- single line, truncated — row height never depends on content
- a native `title` carrying the full value, so nothing is lost, only deferred
- an em dash instead of a blank cell, so empty reads as "intentionally empty" not "failed to load"
- `unicode-bidi: plaintext`, so a note mixing Arabic with Latin identifiers keeps its own
  direction instead of having its punctuation jump to the far end

**Truncation is CSS, not `slice()`** — the text stays selectable and searchable in the DOM.

**The reference renders in a monospace chip**, because it is a paper identifier compared character
by character, not a sentence to be read.

**Mobile:** both columns use the `meta` role rather than `hidden`, so they appear in the compact
card grid under their own labels.

**Testing:** eight component tests guarding the two properties that make a free-text column safe —
that row height never depends on what the user typed, and that nothing disappears silently. My first
version of one test passed a JSX attribute literal containing `\n`, which exercised the wrong path;
it was corrected to pass an expression.

  </Accordion>
</AccordionGroup>

## v0.36.21 — Invoice and voucher entry works again

<sub>2026-12-05</sub>

Fixes a defect that blocked **every** sales invoice from saving and returned a message that
diagnosed nothing. The visible symptom: the AI agent answered "database error" on invoice, receipt
or payment voucher entry. The actual symptom: four stacked defects in a single SQL statement, any
one of which was enough to sink the operation.

| What you saw | What was actually happening |
|---|---|
| "Database error", no detail | Four different Postgres codes all collapsed into one opaque class |
| The invoice never saved | The terminal statement referenced a CTE name that did not exist (`42P01`) |
| It failed always, not sometimes | Both branches — with lines and without — were broken, so no path worked |
| Retries duplicated documents | The `ON CONFLICT` target did not match a partial index (`42P10`) |

<AccordionGroup>
  <Accordion title="Technical detail — the four defects, and how they stayed hidden" icon="code">

**Defect 1 — `42P01`.** The statement closed with `SELECT id FROM ins`, but the CTE was named
`inv`. `ins` never existed. A trivial cause with a decisive effect.

**Defect 2 — `42601`.** The worst one: the `WITH` clause was closed with `LIMIT 1` **before**
`,lines_ins AS (…)` was appended. That produces `LIMIT 1, lines_ins AS`, which the parser reads as
the unsupported `LIMIT #,#` form. Consequently **both branches** failed: invoice with lines and
invoice without.

**Defect 3 — `42P10`.** Migration `0012` created a **partial** index
(`WHERE idempotency_key IS NOT NULL`). An `ON CONFLICT` target must repeat the index predicate
verbatim, otherwise Postgres cannot infer the arbiter index and raises `42P10` — even when the
value is `NULL`.

**Defect 4 — `42703`.** The live database sat at migration `0009` only. The `idempotency_key`
column was added in `0012` and never applied, because migrations had been failing with
`Connection terminated due to connection timeout`. Running the app's own
`runDrizzleMigrations()` applied `0010`–`0012` successfully.

**Why did none of these codes reach the message?** Because `PG_STATE_CODES` contained none of
them, so they fell through to `DB_ERROR` → one generic Arabic sentence. The same applied to the
agent-side classification. All four codes were added, each with an actionable message ("the
database is old — a missing table. Run the schema update, then retry").

**Why did this ship?** Every existing test mocked `salesApi.createInvoice`, proving the tool
*called* the API, never that the SQL *parsed*. `invoiceWriteSql.test.ts` was added: it extracts the
real SQL from `dbHandler.js` and executes it on PGlite. It was proven to fail 5/5 on the pre-fix
code and pass 5/5 after.

**A second defect in the guard itself.** `drizzle/migrations.test.ts` carried a hardcoded file list
ending at `0009`, so it was permanently red — and a permanently red gate is not read, which is
precisely what would have flagged the migration drift. It now derives from disk, plus two new
gates: the two database engines must register the same migration set, and `0012` must be additive
rather than assumed.

  </Accordion>
</AccordionGroup>

## v0.36.20 — Every screenshot now shows in the guide

<sub>2026-12-04</sub>

A documentation release; no application code changed. The guide had a silent rot problem: of the
112 screenshots captured per language, **31 (28%) were committed but never referenced by any page**.
The manual described thirty reports and displayed none of them. A missing image only breaks a page
when someone reads it, which is why nobody noticed.

| What improved | What you will notice |
|---|---|
| **Every report now has a screenshot** | Each of the thirty reports shows its own screen, on the page that explains it |
| **No index page is a gallery** | The reports hub keeps one representative figure per section, not twenty-five |
| **Two new automated gates** | CI fails if a screenshot is captured and never embedded, or if one page grows past 3 MB of images |

<AccordionGroup>
  <Accordion title="Technical detail — placement, and a mistake worth recording" icon="code">
    The first attempt put 25 orphaned figures on `14-reports/02-reports-hub.md`. That page reached
    **6.8 MB** against a site-wide median of 0.45 MB — three times the heaviest legitimate chapter.
    The plan had been to hide them in an `<Accordion>`; that does not work. A collapsed panel still
    emits an `<img>`, so the browser downloads all of it. Collapsing changes the layout, not the
    transfer.

    Figures are now distributed to the page that explains each report (journal entries in the
    accounting chapter, not in a screenshot index). The hub carries one lead figure per catalog
    section (7 total) at 2.51 MB.

    `scripts/docs-wire-reports.mjs` (`npm run docs:wire`) generates the insertions and is idempotent.
    `docs-orphans.mjs` enforces that every PNG appears in a page; `docs-weight.mjs` caps a page at
    3 MB. Both were verified by deliberately breaking them.
  </Accordion>
</AccordionGroup>

---

## v0.36.19 — Batch claims honour reference dependencies

<sub>2026-12-03</sub>

A corrective release. `0.36.18` introduced multi-parent `batchClaim`, but the claim query still
handed out items whose `{{ref}}`/`@ref` targets had not completed — a batch could pick up a line
that had nothing to write yet, then fail or race. This closes that gap.

| What improved | What you will notice |
|---|---|
| **Claims respect reference dependencies** | An item is only claimed once every document it references has finished, not just the ones listed in `after_seq` |
| **Fewer spurious failures in mixed batches** | A batch that mixes `after_seq` ordering with `{{ref}}` references no longer starts a line too early |

<AccordionGroup>
  <Accordion title="Technical detail — what changed in the code" icon="code">
    `browserAiBridge`'s `batchClaim` SQL gained a `NOT EXISTS` guard that rejects an item when any
    sibling in the same batch has a non-null `ref` that is still not `done` and whose token appears in
    the item's arguments — matched against both `@ref` and `{{ref}}` forms:

    ```sql
    AND NOT EXISTS (
      SELECT 1 FROM ai_job_items d
      WHERE d.batch_id = $1::uuid AND d.company_id = $2::uuid
        AND d.ref IS NOT NULL AND d.status <> 'done'
        AND (i.args::text LIKE '%@' || d.ref || '%'
          OR i.args::text LIKE '%{{' || d.ref || '%')
    )
    ```
  </Accordion>
</AccordionGroup>

## v0.36.18 — Retry-safe financial writes, and batches that stop waiting

<sub>2026-12-03</sub>

Nothing new on screen. This release makes the AI assistant's writes **safe to retry** — replaying the
same request no longer creates a duplicate invoice or voucher — and stops a batch from hanging on a
line that can never succeed.

| What improved | What you will notice |
|---|---|
| **Idempotency keys** | Retrying after a dropped connection does not create a second sales invoice, receipt, payment, or expense voucher |
| **Failure cascades to dependents** | When a line other lines depend on fails, those lines are marked failed immediately instead of waiting out the timeout |
| **Stop crosses every wave** | Pressing **Stop** on a multi-wave batch halts the remaining waves instead of finishing them in the background |
| **Append-only chat save** | A long conversation persists only its new messages, instead of rewriting the whole transcript each time |
| **Parallel ledger hydration** | Restoring ledger context in large conversations is faster with an identical result |

<AccordionGroup>
  <Accordion title="Technical detail — what changed in the code" icon="code">
    **`drizzle/0012_idempotency_keys.sql`** adds `idempotency_key varchar(200)` and a partial unique
    index `UNIQUE(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL` to `sales_invoices`,
    `receipt_vouchers`, and `payment_vouchers`. The key is `buildIdempotencyKey(toolName, args)`,
    computed in `toolExecutor.ts` and forwarded as `ctx.idempotencyKey` through the write tool into
    `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING`.

    **`batchRunner.ts`** adds `failDoomedDependents(failedSeq)`, which calls `doomedSeqs(detail.items,
    failedSeq)` and marks every dependent (via `after_seq` and `{{ref}}`/`@ref`) failed. Each dependent
    is best-effort so one database failure cannot abort the whole batch; `wavePartition` handles
    multiple parents.

    **`persistence.ts`** saves append-only: `lastMaxSortOrder` tracks the highest persisted
    `sort_order` and only newer messages are sent with `appendOnly: true`, replacing the previous
    `DELETE` + full rewrite. It falls back to a full replace when an older message was edited, so
    nothing is lost.
  </Accordion>
</AccordionGroup>

## v0.36.17 — Atomic writes, batch processing, parallel hydration

<sub>2026-12-03</sub>

| What improved | What you will notice |
|---|---|
| **Atomic writes** | Every write carries its own key; a retry never duplicates the document |
| **Batch processing** | Resuming a batch re-runs only the failed items, not the successful ones |
| **Parallel hydration** | Account context in long conversations loads in parallel batches (cap 10) |
| **`thought_signature` preserved** | A pending tool call is restored exactly as it was when you reopen the conversation |

<AccordionGroup>
  <Accordion title="Technical detail — what changed in the code" icon="code">
    `ctx.idempotencyKey` is forwarded through every write tool. `applyPaymentToInvoice` uses an atomic
    `WITH updated AS ... RETURNING` query with `safeUserId` for `updated_by`, returning
    `voucherId`/`invoice_id`/`amount_applied`; re-applying an already-linked payment is a no-op. Each
    write is bounded by a week (`writeAttemptKey`/`writeRetryLimit`). `hydrateLedgerBatches` runs
    `getBatch` dates through `Promise.all` instead of sequentially.
    `PendingToolCall.thoughtSignature` is persisted and restored.
  </Accordion>
</AccordionGroup>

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

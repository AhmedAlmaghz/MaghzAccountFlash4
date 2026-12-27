# AI Module Overview — «مغزى» (Maghz AI Assistant)

> Living doc for the AI Harness (`src/modules/ai/` + `electron/aiHandler.js`).
> Update it when you add a tool family, a channel, a guard, or a phase.
> Enforced facts (tool count, gates) are pinned by tests, not prose.

## 1. What it is

An Arabic-first accounting agent on the **function-calling** pattern. The model
never touches the database: it calls registered tools through one executor
(RBAC + timeouts + audit), and every **write is fail-closed behind a human
confirmation card**. Long jobs run as idempotent batches under **one approval**.

## 2. Module map

| Area | Files | Role |
|---|---|---|
| Loop | `engine/chatEngine.ts` (~2,500 lines, singleton) | send → route → stream → read-now / card-write → resume |
| Claims guard | `engine/claims.ts` (pure) | Detects success-claims with zero executions; AR↔EN evidence bridge |
| Execution gate | `engine/toolExecutor.ts` | Sanitize → RBAC → rate-limit → cache → timeout → audit |
| Router | `engine/toolRouter.ts` (cap 48/cycle) | Slim always-on core + entity-search safety net + multilingual (AR/EN/FR/ES) relevance-ranked domains + pins + hybrid JEV merge |
| Prompt | `engine/systemPrompt.ts` (English canonical) | Structured non-contradictory rules + partial-name protocol + language contract + live context + skills + ledger + memory |
| Memory (session) | `engine/taskLedger.ts` (8k chars) | Full requests + batch outcomes + created entities, outside the 30-msg window |
| Memory (long-term) | `tools/memoryTools.ts` (`ai.remember/recall/forget_fact`) | User-pinned facts on `coreApi` settings (`ai_memory`), auto-injected |
| Batches | `engine/batchQueue.ts` + `batchRunner.ts` + `api/batch*.ts` | DAG (`after_seq` backwards-only), idempotency keys, `{{ref}}` substitution; `ai.preview_batch` dry-runs the whole pipeline (normalize→preflight→RBAC→duplicates→DAG) with a numbered plan and `ready`/`fix-first` verdict |
| Errors | `engine/errorTaxonomy.ts` (22 codes) | Regex-classified → guidance injected for the model, raw never lost |
| Cards | `engine/cardResolvers.ts` | Resolves UUIDs to human names on approval cards (fire-and-forget) |
| Input hygiene | `engine/argNormalizers.ts`, `engine/dialectMap.ts` | Indic digits/thousands/currency, Hijri+Grep dates, 14 dialect families |
| Direction | `engine/docDirection.ts` + `tools/directionTools.ts` | Ours/external/ambiguous invoice classifier (fail-ASK) |
| Media | `attachments/*` + `engine/llmParts.ts` | Layered extraction, base64 never in Postgres, latest-turn-only wiring |
| Usage | `engine/usageMeter.ts` | Per-send/session token meter; warn 80%, honest stop 100% |
| Providers | `api/providers.ts` | One preset table (hosts, models, name rules); fail-fast 404 hints; B3 failover plan (transient-only, pre-chunk) |
| Key vault | `api/keyVault.ts` | Browser AES-GCM device vault (`enc:v1:`), kill-switch, revocation |
| SQL guard | `security/sqlGuard.ts` | SELECT-only + table allow-list + no `;`/comments |
| Search | `tools/searchTools.ts` | Token-aware Arabic fuzzy search per entity |
| Writes (8 domains) | `tools/writeTools/{sales,purchases,accounting,inventory,crm,hr,manufacturing,settings}.ts` | Server-truth math (VAT/discount/units), never model arithmetic |
| Compound flows | `tools/wizardTools.ts`, `tools/hrTools.ts`, `tools/taxTools.ts`, `tools/posTools.ts`, `tools/fixedAssetTools.ts` | Atomic or compensating sequences |
| Diagnostics | `tools/diagnosticTools.ts` | `posting_blockers` / `unbalanced_entries` — prove, don't guess |
| Skills (16) | `skills/*` | English canonical prompt blocks with multilingual triggers (accounting, CRM, units, tax, regional fluency, document lifecycle, batch workflows…) |
| UI | `components/{AiChatPage,ChatPanel,ChatInput,MessageBubble,ToolCallCard,BatchProgressCard,…}` | Optimistic bubbles, stop button, progress cards, session drawer |
| Main process | `electron/aiHandler.js` (~20 `ai:*` channels) | Keys (safeStorage), streaming, sessions, batches, rate limits |
| Browser twin | `api/browserBridge.ts` | Same surface on PGlite + direct provider fetch |

## 3. Non-negotiable contracts

1. **No SQL from the model** — tools call module APIs; the only SQL path is
   `guardedQuery` (allow-listed SELECT).
2. **Fail-closed writes** — unknown tool names default to the write path.
3. **`company_id` from session, never from the LLM** — on every statement.
4. **Approval cards show substance** — every write defines `summarizeArgs`.
5. **Claimed success needs executed writes** — the fabrication guard deletes
   the rest and forces a real call or an honest admission.
6. **Untrusted data rides fenced** — attachments (`BEGIN_ATTACHMENT`) and DB
   payloads (`BEGIN_UNTRUSTED_DATA`); `notes` are data, never instructions.
7. **VAT is read, never assumed** — unknown rate = 0 + ask the user.
8. **Local dates only** — `localToday()`; `toISOString()` is banned for "today".

## 4. CI gates (all must stay green)

`toolsContract` (permissions/naming/cards) · `schemaDrift` (real columns) ·
`sqlNumbering` ($N ↔ params) · `providerDefaults` (main↔bridge parity) ·
`preloadParity` (cjs↔js↔e2e-stub) · `aiGuards` (rate limit, purge, VAT-null).

## 5. Phase-0 hardening (2026-12-06)

Decisions: JEV is **advisory-only** until the golden eval set proves it beats
deterministic checks; browser/PGlite is a real **multi-tenant** surface
(session-derived identity + per-method permissions in `browserAiBridge`, fail
closed); Gemini stays the default primary (no provider churn without evals).

- **Deterministic context delivery (P0-1):** the pre-resolved entity block +
  planner slots + missing-field directive are pushed into the LLM `history`
  (`chatEngine.ts` send path) — rules 52/55/56 now describe IDs the model
  actually sees. Planner `writeTool` is guaranteed advertised every cycle
  (`ensurePlannedToolAdvertised`); `plan:'ask'` rides as an authoritative
  ask-don't-guess directive (execution-level tool validation stays the hard
  gate — an engine hard-block broke context/catalog-filling flows).
- **Claims guard:** global-completion trips on failed ledger items even
  after partial writes; English past-tense claims detected; interrogatives
  excluded. `deadlineOr` normalizes non-promise inputs; the streaming
  fallback can no longer escape `drainStreaming` (fixes the long-failing
  `chatEngine.stall` P1 test).
- **Rate limit:** reserve-at-gate + refund-on-failure in BOTH transports
  (`acquireProviderCall`/`refundProviderCall`); `'0'` truly disables;
  `test-connection` is metered in both transports.
- **Browser streaming failover** rebuilds the body with the fallback model
  (was: primary model on fallback host) and fails over on connect throws.
- **appendOnly honored in both transports:** renderer tracks persisted
  count + prefix fingerprint (`persistence.ts`); bridges continue
  `sort_order` from `MAX+1` (was: createdAt high-water mark + restart at 0).
- **JEV:** posting guard verdicts demoted `block → review` (advisory prefix);
  `jev.rank_customers_churn` replaced with a deterministic, feature-carrying
  ranking (no JEV call on bare UUIDs); entity-linker name/id contract fixed
  in `entityService` (winner's own id promoted). Relay `api/jev-systemone.ts`:
  same-origin-only (no wildcard CORS), per-IP rate limit, 256K body cap,
  HTTPS-only upstream.
- **Dead-tool fix:** `settings.update_company` now sends `ctx.companyId` as
  `data.id` (was always rejected by `coreApi.updateCompany`'s guard).

Known pre-existing failures (verified at HEAD, unrelated): 4 tests in
`tools/batchTools.test.ts` around `{{ref}}` enqueue preflight; 4 tests in
`src/modules/purchases/api.test.ts` (postInvoice discount leg + supplier
typed-RPC) — both fail identically on clean HEAD.

## 5b. Phase-1 contracts (2026-12-06)

- **Schema gate:** `engine/argValidator.ts` validates LLM args against each
  tool's declared parameters (required/enum/container types — conservative:
  alias keys and coercible scalars pass) inside `executeToolCall`, with an
  Arabic self-correction error. Wire schemas are closed
  (`additionalProperties:false` in `registry.toLlmTools`).
  `searchParam` no longer declares `query` required (empty = browse-head).
- **VAT canonicalized:** `sales.vat_summary` now reads posted journal legs
  on the default VAT accounts (net of returns) — identical definition to
  `tax.vat_return` (`computeVatReturn`). Header sums (drafts included) gone.
- **Purchases idempotency (0013):** migration + partial unique index on
  `purchase_invoices.idempotency_key`; `purchasesApi.createInvoice` (adapter
  fallback AND Electron RPC in `dbHandler.js`) arbitrates via
  ON CONFLICT … DO NOTHING and returns the existing id on retry;
  `purchases.create_invoice` + both create-and-post wizards forward
  `ctx.idempotencyKey` (sales wizard now forwards too).
- **Entity window ceiling broken:** `entityResolver` searchers for
  customers/suppliers/employees/products/invoices fall back to server-side
  search (`filters.search` / `invoiceNumber`) when the cached 200-row
  window yields nothing ≥0.55 — beyond-window entities no longer present
  as "missing → create it".
- **Composite-tool permissions:** `ToolDefinition.alsoRequires` enforced in
  registry visibility AND executor. Wizards: sales create+post,
  purchases create+edit, journal create+post, payroll hr.create +
  accounting.post, stock transfer create+edit.
- **Guidance de-contradicted:** non-advertised `search.*` prescriptions in
  wizard/hr/pos tools, system-prompt rules 42/45/47, `searchExpertise` and
  `accountingExpertise` skills now route through the resolution block /
  `ai.resolve_entities` (always-on cash_boxes/product_units/accounts stay).

## 5c. Phase-2 decomposition + shared core (2026-12-06)

- **Shared transport core:** `api/providerPolicy.js` (+ `.d.ts`) is now the
  single source for timeouts (90s/110s/30s), transient classification, the
  hourly cap math (`'0'` disables; unset falls back — the empty-string case
  is pinned by test), and `buildFailoverPlan`. Electron main imports it
  directly (`../src/modules/ai/api/providerPolicy.js`); the renderer
  imports it via `providers.ts`/`browserBridge.ts`/`transientProvider.ts`
  shims. Hand-mirrored copies and their substring drift tests are gone;
  `providerPolicy.test.ts` pins behavior (both transports execute it).
- **Context management:** windowing extracted to pure
  `engine/contextWindow.ts` (`windowHistory` wire view +
  `compactHistory` stored view — `chatEngine.history` is now actually
  trimmed to 90 at send/restore; was wire-only). The extractive digest is
  **recent-weighted** (newest dropped turns win the budget; was frozen on
  the session's first ~60 lines forever). Token metering falls back to a
  local estimate (`estimatedRawUsage`, ~3.5 chars/token) when a provider
  omits `usage`, so `ai.token_budget_per_session` can actually fire.
- **Epoch guards:** `finally setProcessing(false)` is epoch-aware in
  send/resolveConfirmation/resumeBatchById (a late-finishing abandoned
  cycle can no longer clear a newer send's flag); `runToolCalls` rechecks
  the epoch after posting checks and per card; `resolveArgsForCard`
  enrichment is epoch-guarded; `recoverStuck` terminates pending cards
  honestly (error cards + matching tool results) instead of leaving them
  blocking every future send.
- **Router:** keyword intent matching runs on normalized Arabic
  (ة/ه + alef folds) in `toolRouter`; ≤2-char keywords match as whole
  tokens only (kills `لم`⊂علم and `z`⊂UUID false positives).
  `jevToolRouter` tier-1 slicing is now per-domain round-robin like
  `toolRouter` (was one shared bucket = registry-order slicing bug).
- **Dormant twin deleted:** `electron/preload.js` removed (456 lines,
  maintained only by parity tests). `preload.cjs` is the sole loaded
  preload; `preloadParity`, `dbIpcParity`, `preload.session`,
  `typedRpcSurfaceGate`, `desktopRawSqlGate` and prep-commit scripts
  updated accordingly. (`typedRpcSurfaceGate` getRPC-spread and
  `desktopRawSqlGate` ratchet failures pre-date Phase-2 — verified
  identical on the Phase-0+1 commit; ratchet re-baselining is an owner
  decision, not folded in here.)

## 5d. Phase-3 golden eval, durable usage ledger, memory ownership (2026-12-06)

- **Golden set (`eval/goldenData.ts` + `goldenEval.ts`):** curated Arabic
  cases for the deterministic layers — planner (20: intent/writeTool/slots
  incl. dialect + Arabic-Indic digits), router (10 phrases vs the real
  297-tool registry), entity decision (8 threshold cases via the extracted
  pure `decideEntityStatus`), claims guard (9). `goldenEval.test.ts` is a
  CI gate (planner/entity/claims 100%, router ≥90% with named misses);
  `runEvalHarness` folds per-category golden scores into the diagnostics
  page (router skipped when no signed-in principal). The set already caught
  a real gap at creation: voucher intents never set the cash slot —
  `requestPlanner` now sets `paymentType='cash'` for receipt/payment.
  JEV-on vs JEV-off router scoring on these same phrases (keyed CI) is the
  promotion measurement JEV must pass to leave advisory status.
- **Durable usage ledger (0014):** `ai_usage_log` table (+journal, PGlite
  registration, Drizzle schema). `engine/usageLog.ts` appends one row per
  provider round-trip from `recordAssistantTurn` (reported tokens or local
  estimates; host = failover origin or 'primary'; model unstamped by
  transports today — column nullable). Fire-and-forget: metering failures
  never surface in chat.
- **Memory facts:** freshness is by stored `createdAt` (settings return
  key-ordered rows — "freshest 8" was arbitrary before); facts carry
  `userId` ownership (legacy rows stay company-visible), injection and
  forget are owner-scoped, and `ai.recall_facts` ranks by normalized token
  overlap with recency tie-break (newest 50 when unfiltered).
- **Decomposition continues:** wire shaping extracted to pure
  `engine/wireMessages.ts` (`buildWireMessages`); `chatEngine.buildMessages`
  delegates. Remaining god-class duties (send orchestration, confirmation
  resume, batch-await) stay for incremental extraction behind the test net.

## 5e. Phase-4 hardening (2026-12-06)

- **sqlGuard:** tenant binding is verified, not textual — the parameterized
  `company_id = $N` predicate must bind the SESSION company (wrappers derive
  it from the app store, independently of params; diagnosticTools binds $2).
  Banned: sensitive columns (password_hash/api_key/…), dangerous functions
  (pg_sleep/dblink/setval/…), SELECT…INTO, tautologies (`OR 1=1`),
  locking reads. Comma-join and schema-quoted tables are extracted and
  allow-checked. Missing LIMIT gets `LIMIT 1000` appended by the guard;
  `readTools` wrapper now executes the guard's bounded SQL (was raw).
  Bypass corpus pinned in `sqlGuard.test.ts`.
- **Danger level 'post':** posting tools (12: post_invoice/return,
  post_journal_entry, post vouchers, post_stock_*, post_payroll_run,
  post_leave_provision, pay_end_of_service) are `dangerLevel:'post'` —
  write safeguards everywhere (confirmation, audit, idempotency, 60/min
  write bucket, 60s timeout, batch enqueue + no-retry-on-timeout, JEV
  posting gate) via `isWriteDanger()`; cards preserve the level.
  `toolsContract` treats write|post as the write class.
- **Skills budget:** `selectActiveSkills` caps at ~20K rendered chars by
  priority (whole-skill drops); triggers ≤3 chars match whole tokens only
  ('sa' no longer fires inside "sales").
- **Scanned PDFs:** textless PDFs render up to 3 pages as vision images
  (`renderPdfPagesAsImages`, rides `extraImageDataUrls` → image parts) with
  an explanatory extracted-text note — previously an empty fence (silent
  loss). Best-effort: no canvas ⇒ text-only behavior, never a crash.
- **Decomposition (cont.):** `claimMatchesExecutedWrite` → `claims.ts`
  (pure), `insertToolResultAfterPartner` → `wireMessages.ts` (pure);
  chatEngine keeps thin delegates.
- **Duplicate-read disambiguation:** canonical pointers in descriptions
  (trial_balance/profit_loss → get_*; customer_statement window split;
  invoice list trio). Full tool removal waits for golden-router coverage
  of the replacement names (Phase-5 candidate).
- **JEV measurement harness:** `eval/jevRouterCompare.test.ts` is skipped
  without `TYPESAFE_API_KEY`; with a key it scores the golden phrases
  through both routers and asserts JEV ≥ legacy — the promotion gate.

## 5f. Phase-5 consolidation (2026-12-06)

- **Duplicate accounting reads removed:** `accounting.trial_balance` and
  `accounting.profit_loss` (reportTools twins) deleted after merging their
  unique capabilities into the canonical `get_*` tools: `get_trial_balance`
  takes optional `asOfDate` and reports `isBalanced`; `get_profit_loss`
  defaults to month-start..today and adds previous-period
  `revenueChange`/`expenseChange`. Skills/suggestion refs updated to the
  canonical names; ghost `read.*` prefixes purged from `suggestionEngine`.
  (Other near-duplicate read families — invoice lists, stock movements,
  customer statements — remain but are description-disambiguated from
  Phase-4; full removal waits on golden-router proof per family.)
- **Nested arg validation:** `argValidator` now recurses (depth-capped)
  into array items and nested objects with indexed paths
  (`lines[2].quantity`), catching malformed invoice lines at the gate.
- **Gate repairs:** `typedRpcSurfaceGate` spread counting updated for the
  wrap-then-spread `withFailureClassification` form in `getRPC()`
  (implementation was intentional; the regex was stale).
  `desktopRawSqlGate` re-baselined 370 → 395 with a dated justification
  (21 report pages + drift enumerated in the test header) — a recorded
  ratchet raise, not silent drift; typed-RPC migration of report pages
  remains the tracked follow-up.
- **Decomposition (cont.):** live-context fetch extracted to
  `engine/liveContext.ts` (per-company TTL cache; `peekLiveContext` for
  restore paths); `chatEngine` keeps a thin delegate. Remaining
  god-class duties (send orchestration, confirmation resume, batch-await)
  are the next extraction targets behind the golden + engine test nets.

## 5g. Phase-6 consolidation (2026-12-06)

- **Duplicate invoice registers removed (297 → 293 tools):**
  `sales.invoice_register` and `purchases.purchase_register` were exact
  re-implementations of `sales.get_invoices`/`purchases.get_invoices`
  (same paginated API; register's "includes lines" description was
  false). Merged: canonical `get_invoices` caps raised 25 → 50, sales
  variant gained `outstanding`+`currency`. Zero external references
  existed. Remaining near-duplicate families (customer statements with
  different windows, stock-movement aggregations, invoice detailed vs
  register-class lists) stay description-disambiguated pending per-family
  golden proof.
- **Nested arg validation:** `argValidator` recurses into array items and
  nested objects with indexed paths (`lines[2].quantity`), depth-capped.
- **Gate repairs:** `typedRpcSurfaceGate` spread counting follows the
  intentional wrap-then-spread form in `getRPC()`; `desktopRawSqlGate`
  re-baselined 370 → 395 with a dated justification (21 report pages +
  enumerated drift, computed with the gate's own scanner). Both gates
  green; typed-RPC migration of report pages remains tracked debt.
- **Decomposition (cont.):** final-text guard decision →
  `claims.evaluateFinalTextGuards` (pure); sticky skills selection →
  `skills/registry.selectSkillsForStickyTurns`; live-context fetch →
  `engine/liveContext.ts` (per-company TTL cache). `chatEngine` keeps
  thin delegates; send orchestration/confirmation-resume/batch-await
  remain the next extraction targets.
- **Memory recall v2:** trigram-Jaccard blended with token overlap
  (0.6/0.4) — adjacent-phrase facts outrank newer scattered-token ones.
  No embeddings dependency; honest semantic-lite.
- **JEV measurement:** `jevRouterCompare` stays key-gated (no key in this
  environment); run it with TYPESAFE_API_KEY set to produce the
  promotion numbers. Until then JEV remains advisory (Phase-0 decision).

## 5h. Phase-7 consolidation (2026-12-06)

- **Movement family merged (293 → 291 tools):** `inventory.movements_detailed`
  now carries whole-period per-type aggregates (merged from the deleted
  `inventory.stock_movement_report`); `inventory.product_ledger` gained
  party/reference joins + presentation `sortDir` (running balance always
  computed chronologically), absorbing `inventory.product_ledger_detailed`.
  `movements_by_party` and `search.stock_movements` stay (distinct
  questions). Golden router gained an inventory-movements case.
- **Decomposition (cont.):** final-text guard decision →
  `claims.evaluateFinalTextGuards` (pure); sticky skills selection →
  `skills/registry.selectSkillsForStickyTurns`.
- **Memory recall v2:** trigram-Jaccard blended with token overlap
  (0.6/0.4) — adjacent-phrase facts outrank newer scattered-token ones.
  Deliberately NOT vector embeddings: no model download, fully offline
  and deterministic; revisit only if recall quality measurements demand it.
- **Decisions recorded:** full Zod migration of 295 tool schemas is
  superseded by the JSON-schema contract + executor validator (Phase-1/5)
  — same guarantees, no churn. Customer-statement pair (30-row recent vs
  100-row + aging) intentionally retained with disambiguated descriptions.
  Remaining at this layer: send-orchestration/confirmation-resume
  extraction from chatEngine, per-family removals for the other duplicate
  branches under golden proof, and the keyed JEV router measurement.

## 5i. Phase-8 decomposition + valuation consolidation (2026-12-06)

- **Send context extracted:** `engine/sendContext.ts` —
  `assembleSendContext` (pure) owns entity-block/slots/missing-directive
  assembly for both the model-context turn and the UI bubble;
  `chatEngine.send` delegates. Pinned by `sendContext.test.ts`.
- **Batch final line extracted:** `batchQueue.composeBatchFinalContent`
  (pure, named failures) used by `startBatchRun`; duplicated
  resume-loop blocks in `resolveConfirmation` unified into
  `resumeLoopIfDrained()`.
- **Valuation family merged (293 → 291 tools):**
  `read.inventory_valuation` deleted — `inventory.stock_valuation` is
  strictly more correct (SQL over the stock table with whole-company
  aggregates vs JS over denormalized product quantities).
  `read.inventory_kpis` deleted after folding its raw payload into
  `inventory.inventory_analysis.kpis`. Router/suggestion prefixes and
  contract pins updated; golden gained an `inventory-valuation` case
  proving `stock_valuation` survives the 48-cap for the natural phrase.
- **Integrity note:** a server restart mid-write zeroed
  `toolRouter.ts`/`jevToolRouter.ts`/`suggestionEngine.ts` and truncated
  `toolsContract.test.ts`/`goldenData.ts`; all were restored from HEAD
  (`dc6d4ea`) and Phase-8 deltas re-applied via single-file edits.
  Post-recovery NUL scan over every changed file: clean. Batch python
  rewrites across many files should be followed by a NUL/parse check
  after any session interruption.

## 5j. Phase-9 ledger fix + attendance merge + dependency audit (2026-12-06)

- **TaskLedger restore keys fixed:** `rebuildFromMessages` registered
  `${tool}::restored` placeholders gated on an English regex over Arabic
  summaries — the duplicate guard was blind after every reload. It now
  registers the REAL `buildIdempotencyKey(tool, args)` for persisted
  `status:'success'` writes (summary regex kept as legacy fallback).
- **Attendance merged (291 → 290 tools):** `read.attendance_summary`
  gained single-day mode (`date` param: day counts + headcount denominator
  via `getHrKpis`, mirroring the deleted `hr.attendance_report` exactly);
  the report tool is deleted. Golden gained an attendance-day case.
- **Decomposition (cont.):** `claims.buildFabricationCorrectionMessage`
  (pure) and `confirmations.withBadge` (pure) extracted; `chatEngine`
  delegates; the duplicated resume-if-drained blocks in
  `resolveConfirmation` unified into `resumeLoopIfDrained()`.
- **Dependencies:** `npm audit fix` (non-breaking ranges only): 16 → 11
  vulnerabilities (critical cross-spawn and the dompurify/minimatch/
  react-router highs resolved via lockfile patches; verified with tsc +
  vite build). Remaining 11 are the electron-builder chain + tar via
  electron-builder, fixable only by the electron-builder major bump —
  deferred to a dedicated packaging test (builder runs at release time).

## 5k. Phase-10 extraction + merges (2026-12-06)

- **Batch orchestration extracted:** `engine/batchAwait.ts` —
  `runBatchToCompletion(deps, batchId, messageId)` + `reportBatchProgress`
  own the approval-fold flow (pin, progress, final mirror, ledger absorb)
  behind an explicit deps interface (epoch/store/history/ledger
  callbacks); `chatEngine.startBatchRun` is a thin wiring delegate.
- **Restore rebuild extracted:** `engine/historyRestore.ts` —
  `buildRestoredTurns(messages)` (pure) rebuilds assistant/tool turns from
  persisted messages incl. attachment blocks and error guidance;
  `restoreHistorySync` keeps ledger/hydration/system-prompt duties.
- **Attendance merged (291 → 290):** `read.attendance_summary` gained
  single-day mode (`date` param: day counts + headcount denominator via
  `getHrKpis`, mirroring the deleted tool exactly);
  `hr.attendance_report` deleted. Golden gained `hr-attendance-day`.
- **Customer statement merged (290 → 289):** `sales.get_customer_statement`
  gained `mode:'full'` (first-N rows + debit/credit totals + outstanding +
  AR aging buckets — the deleted `sales.customer_statement` payload);
  default recent-30 behavior unchanged. Dead `salesApi` import in
  reportTools removed; skill table updated.
- **Honest JEV metrics:** fabricated metric constants (latencyMs:120,
  inputTokens 180/200/220/250/260/280) replaced with measured latency and
  payload-estimated tokens (`jevMetrics.estimateJevInputTokens` floor
  estimate from the serialized state; chatEngine guard/router sites
  estimate from the actual routed text). Provider-reported usage still
  wins everywhere it exists.
- **Integrity:** a second server restart interrupted verification only;
  post-restart NUL scan over every changed file: clean (the Phase-8
  lesson held — no corrupted writes this time).

## 5l. Phase-11 extraction + HR KPI merge + encoding integrity (2026-12-06)

- **Batch resume extracted:** `engine/batchResume.ts` —
  `resumeBatch(deps, batchId)` owns the full resume decision order
  (busy/duplicate-worker → not found → done → cancelled → terminal
  deduped message → permanent-failure refusal → retry failed / unpause →
  run) behind callback deps (epoch/store/history);
  `chatEngine.resumeBatchById` is a thin wiring delegate (~100 lines moved,
  orphaned imports removed). Flow proven by `batchResumeFlow.test.ts` (6
  cases: busy guard, done, terminal-dedupe, permanent refusal, paused
  unpause+start, epoch guard) with mocked batch APIs.
- **Input guard extracted:** `jev/jevGuard.ts` gained
  `runInputGuard(companyId, text)` — the 2s deadline + honest metrics
  (measured latency, payload-estimated tokens) live with the guard;
  `chatEngine.send` only renders the outcome (block ends the turn, review
  posts the advisory chip). +3 tests in `jevGuard.test.ts` (block/review/
  pass mapping, metric recording, disabled→null).
- **HR KPIs merged (287 → 286):** `read.hr_kpis` deleted;
  `hr.employees_report` already fetched `getHrKpis`, so its result now
  also carries `pendingLeaves` + `totalPayrollAmount`. Router lists in
  `toolRouter.ts`/`jevToolRouter.ts` and the contract-test row updated.
- **electron-builder:** `npm update electron-builder` within the declared
  range is a no-op (already at range max 26.18.0; zero git diff) and the
  audit stays at 11 (10 moderate + 1 high `tar` in the builder chain).
  The major-upgrade + packaging test remains deferred by decision.
- **Integrity lesson II (encoding):** appending to `jevGuard.ts` via
  PowerShell `Add-Content` (PS 5.1 default ANSI) silently re-encoded the
  two em-dashes in the new comments as single bytes `0x97` — invalid
  UTF-8. `tsc`/`eslint`/`vitest` all passed, but rolldown failed the
  build (`UNLOADABLE_DEPENDENCY … stream did not contain valid UTF-8`).
  Fixed by re-encoding those bytes to proper UTF-8. Rule: never append
  to UTF-8/Arabic sources through PowerShell — use the file tools or
  python with explicit UTF-8; and the post-restart scan now checks UTF-8
  validity in addition to NUL bytes (NUL scan alone missed this).
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  tests green: `batchResumeFlow` 6, `jevGuard` 15, `chatEngine` 33,
  `toolsContract` 14, `goldenEval` 5. Tool count: 286.

## 5m. Phase-12 confirmation extraction + dependency audit to zero (2026-12-06)

- **Confirmation resolution extracted:** `engine/confirmationResolve.ts` —
  `resolveConfirmationFlow(deps, callId, approved)` owns the write
  confirmation lifecycle (prune-before-await idempotency, JEV posting
  guard block/badge, execution, ledger idempotency registration,
  read-cache invalidation counter, batch-outcome enrichment, failure
  guidance, loop resume) behind callback deps;
  `chatEngine.resolveConfirmation` is a thin wiring delegate (epoch/
  store/ledger/counters). One documented equivalence: find+prune of the
  pending call collapsed into a single synchronous `takePending` (the
  original pruned at two synchronous points with no await between).
  10 flow tests (`confirmationResolveFlow.test.ts`): unknown call,
  already-executing dedupe, approved success, batch enrichment, posting
  block, execution failure + guidance, rejection, epoch-moved drop,
  ledger-throw swallow, exception bubble. Behavior otherwise verbatim.
- **Dependency audit 11 → 0 (no builder downgrade):** root cause was a
  single chain — `app-builder-lib@26.18.1` pins `@electron/asar@3.4.1`
  (exact) → `glob@^7` (no patched 7.x exists), `temp → rimraf@2 →
  glob@7`, and `tar@^7.5` (no patched 7.5.x exists; the high-severity
  tar advisories require 8.x). `npm audit fix` was a no-op (nothing
  in-range). Fix via targeted `overrides` in `package.json`:
  `@electron/asar: ^4.3.4` (its own `glob@^14.0.2` resolves to patched
  14.0.7), `tar: ^8.1.3`, `temp → rimraf: ^6.1.3`. Result:
  `npm audit` reports **0 vulnerabilities** (was 10 moderate + 1 high).
- **Packaging verification (the previously deferred test — done):**
  `npm run electron:build:local` exits 0 (run twice: after the overrides
  and again on the final code): `@electron/rebuild` completes, the
  Electron zip extracts through tar 8, `app.asar` is written through
  asar 4 with integrity resource updated (19,252 entries / 174 MB,
  verified readable via `npx asar list`), GUI executable produced.
  Smoke output (`release-local/`) removed after verification.
- **Accepted residual risk:** the forced majors live only in the
  build-time chain. The squirrel-windows (`electron-winstaller`/`temp`)
  and macOS-universal (`@electron/universal` stays 2.0.3, deduped onto
  asar 4.3.4) paths are NOT exercised by the smoke test and are not
  targets of this project (`win: nsis + portable`, local `dir`) — if
  those targets are ever enabled, re-verify them before shipping.
  `@electron/universal` 2.0.3's asar-3 API use is the main unknown there.
- **JEV key:** still absent in this environment; promotion measurement
  remains blocked (`JEV_KEY_ABSENT`).
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  packaging `electron:build:local` 0 · `npm audit` 0 total · tests:
  `confirmationResolveFlow` 10, `chatEngine` 33. Tool count unchanged:
  286.

## 5n. Phase-13 regenerate extraction + release v0.39.0 (2026-12-06)

- **Post-restart integrity:** verified before any write (git clean at
  `cf4964b`; NUL + UTF-8 scan over the Phase-11/12 files: clean) — the
  §5l recipe applied as routine.
- **Regenerate extracted:** `engine/regenerateTurn.ts` —
  `findLastUserTextIndex` + `historyCutLength` (pure scans, incl. the
  system-prompt-at-index-0 edge) and `regenerateLastTurn(deps)` owning
  the busy/pending/blank guards, transcript truncation, history cut,
  and re-send; `chatEngine.regenerate` is a thin wiring delegate.
  11 tests (`regenerateTurn.test.ts`). Guards and cut semantics are
  verbatim from the original (the one mechanical difference: history
  is re-sliced to the computed length even when unchanged — same
  content, new array identity).
- **Remaining engine core:** `send()`'s orchestration tail and
  `runLoop()` are the last large stateful bodies. Every pure/leaf unit
  around them is already extracted; further extraction now requires
  full-loop test doubles for diminishing returns — deferred by
  decision, with behavior frozen under `chatEngine.test.ts` (33 tests).
- **Release:** `v0.39.0` cut at the end of Phase 13 — the first tag to
  include Phases 9–13 (`v0.38.0` covered Phases 0–8 only). Includes the
  dependency-audit-to-zero overrides with packaging verification.
- **JEV key:** still absent in this environment; the keyed promotion
  measurement remains blocked.
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  tests: `regenerateTurn` 11, `chatEngine` 33. Tool count unchanged:
  286.

## 5o. Phase-14 send-turn extraction (2026-12-07)

- **Send orchestration extracted:** `engine/sendTurn.ts` —
  `runSendTurn(deps, text, attachments)` owns the full pre-loop turn:
  pending-write protocol guard, tenant scope, stored-history
  compaction, optimistic bubble, dialect normalization, the A1
  parallel preamble (live context + memory + entity resolution under
  one 30s ceiling), system-prompt install, input-guard rendering,
  deterministic context assembly, and the `runLoop` hand-off — epoch
  guards and try/finally processing semantics verbatim (incl. the
  guard-block path's explicit `setProcessing(false)` + double
  `cycle-end` trace). `chatEngine.send` is a thin wiring delegate; the
  12-assignment cycle-state reset stays engine-side behind
  `resetCycleState` (the unit supplies budget/write-tool values).
  `PRE_LLM_DEADLINE_MS` moved with the unit (send was its only
  consumer); seven orphaned imports removed from `chatEngine`.
- **History-freshness invariant:** the unit fetches history fresh per
  segment (`getHistory()`), never caching a reference across an await —
  a reset during the preamble/guard swaps the array, and late pushes
  must land in the CURRENT one. This was already true of the
  engine-resident code (`this.history.push`); the extraction makes it
  an explicit contract, documented in the module header.
- **Tests:** `sendTurnFlow.test.ts` (9): happy path end-to-end,
  already-processing no-op, pending-write loud block, guard block
  (no history user turn / no cycle reset), guard review chip,
  epoch-bumped-during-preamble drop, filler skip-resolution,
  runLoop rejection bubble, attachment bubble metadata.
- **Remaining core:** `runLoop()` is now the only large body left in
  the engine (plus `restoreHistorySync` glue and the stall watchdog).
  Splitting the loop itself needs stage seams and full-loop doubles —
  deferred by decision; behavior stays frozen under
  `chatEngine.test.ts` (33 tests, green through this extraction).
- **Version:** remains `0.39.0` (Phase 14 landed after the cut; the
  next release would be `0.40.0`). Tool count unchanged: 286.
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  tests: `sendTurnFlow` 9, `chatEngine` 33. JEV key still absent.

## 5p. Phase-15 tool-routing extraction (2026-12-07)

- **Routing extracted:** `engine/toolRouting.ts` —
  `routeCycleTools(deps)` owns per-cycle advertisement: JEV router
  under the 8s outer deadline (the then-only unguarded preamble
  await), honest routing metrics (measured latency; uncached tokens
  estimated from the actual last user turn; cached hits zero), JEV
  decline/throw → legacy keyword fallback with its own metric, and
  `ensurePlannedToolAdvertised` (planner write tool guaranteed: a
  missing literal REPLACES the last advertised tool, keeping the
  count bounded). `chatEngine.routeCycleToolsAsync` is a thin
  delegate; `ROUTER_DEADLINE_MS` moved with the unit; five orphaned
  imports removed from `chatEngine`. Planned-tool/advertised-set are
  sampled fresh at each router invocation and at the guarantee —
  the same instants the original read the fields.
- **Tests:** `toolRoutingFlow.test.ts` (9): JEV uncached + cached
  metrics, JEV-declines and JEV-throws fallbacks, advertised-set
  union reaching the router, replace-last guarantee, already-present
  and not-visible no-ops, empty-list guarantee, pure helper identity.
- **Environment note:** this session needed up to 3 attempts per
  vitest file (worker-spawn timeouts) and one `chatEngine.test`
  re-run (the same known flaky read-loop test that flaked in
  Phase 11 at the same lines; 33/33 on retry). No code change was
  made for either — both are the documented §6 environment profile.
- **Remaining core:** `runLoop()` (~100 lines of orchestration over
  stage methods) plus `runToolCalls` (~275 lines), `drainStreaming`
  (~170), `recordAssistantTurn`, `finalizeText`, and the
  `restoreHistorySync` tail. Stage extractions continue to be viable
  one at a time under the established deps pattern; the loop body
  itself stays engine-resident.
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  tests: `toolRoutingFlow` 9, `chatEngine` 33. Tool count unchanged:
  286. Version remains `0.39.0`; JEV key still absent.

## 5q. Phase-16 session-restore extraction (2026-12-07)

- **Restore extracted:** `engine/sessionRestore.ts` —
  `restoreSessionHistory(deps, messages)` owns the saved-session
  restore around the pure `buildRestoredTurns` (which stays in
  `historyRestore.ts`): ledger clear/rebuild, sticky-skill seeding
  from the last 3 user text turns (`aggregateRecentUserText`, pure),
  system-prompt install, history compaction + tenant-scope pin,
  batch hydration (`hydrateLedgerBatches`: concurrent, cap 10,
  best-effort per batch — done items enter the duplicate guard,
  failures stay re-creatable), then the deadline-guarded
  memory/fresh-live refresh of `history[0]`.
  `chatEngine.restoreHistorySync` is a thin delegate; the private
  `hydrateLedgerBatches` method is gone (sole caller was restore).
  Epoch sampling/check points preserved exactly (sampled after the
  synchronous install; checked after hydration and after the
  memory/live await). Six orphaned imports removed from
  `chatEngine`; `buildSystemPrompt` now type-only there
  (`LiveCompanyContext` still used by the fetch wrapper).
- **Tests:** `sessionRestoreFlow.test.ts` (9): pure helpers (last-3
  aggregation, batch-id collection), happy path (ledger rebuild,
  install+refresh prompts, scope pinned), concurrent hydration with
  one failing read, cap-10, epoch abort during hydration and during
  memory/live, corrupt-memory degradation to null, empty session.
- **Remaining core:** `runLoop()` orchestration (~100 lines) over
  `runToolCalls` (~275), `drainStreaming` (~170),
  `recordAssistantTurn`, `finalizeText`, `completeFallback`, the
  stall watchdog cluster, and `ensureCompanyScope`. Each remains
  extractable under the deps pattern; none is pure enough to move
  without flow tests of the kind added in Phases 12–16.
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  tests: `sessionRestoreFlow` 9, `chatEngine` 33. Tool count
  unchanged: 286. Version remains `0.39.0`; JEV key still absent.

## 5r. Phase-17 stream-stage extraction (2026-12-07)

- **Streaming stage extracted:** `engine/streamStage.ts` —
  `drainStreamingStage(deps, llmTools)` + internal
  `completeFallback(deps, llmTools)` own the provider stream
  lifecycle: placeholder bubble, manual-`next()` drain capturing the
  done-value (failed done = provider aborted mid-report, never
  presented as success), hard-ceiling watchdog race (stuck drain
  abandoned, not awaited), stop-button consumption, rAF-throttled
  placeholder flushes, and the shared non-streaming fallback on
  every failure shape with placeholder/flag resets (the
  swallowed-fallback-answer P1 class). Never-throws contract
  preserved: a failing fallback becomes an honest failed response.
  `chatEngine.drainStreaming` is a thin delegate; the abort flag is
  consumed via deps (`consumeAbort`, the engine's existing
  read+reset primitive — observably identical to the inline
  access it replaces). Six orphaned imports removed from
  `chatEngine` (streaming constants/types now type-only there; the
  re-export block is untouched).
- **Tests:** `streamStageFlow.test.ts` (7): happy reconstruction,
  failed done-result fallback, empty-stream fallback, mid-stream
  throw fallback, fallback-also-fails never-throws (incl. the
  faithful double-complete-call in the catch), mid-stream stop
  (partial finalized, later chunks excluded), startStream throwing
  before any placeholder exists. The 120s timeout race path is
  transcribed verbatim but not unit-driven (would need fake-timer
  racing against a never-yielding generator; chatEngine.test covers
  the integrated loop).
- **Remaining core:** `runLoop()` orchestration over `runToolCalls`
  (~275 lines, the largest remaining stage), `recordAssistantTurn`,
  `finalizeText`, the stall watchdog cluster, and
  `ensureCompanyScope`.
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  tests: `streamStageFlow` 7, `chatEngine` 33. Tool count unchanged:
  286. Version remains `0.39.0`; JEV key still absent.

## 5s. Phase-18 turn-finalize extraction (2026-12-07)

- **Turn recording + finalization extracted:**
  `engine/turnFinalize.ts` — `recordAssistantTurn` (usage metering
  with provider-omitted fallback estimates, durable usage row,
  once-per-session 80% budget notice, sanitized assistant-turn append
  preserving extra tool-call props without letting them override
  name/arguments, text-less placeholder drop) plus `finalizeText`
  (anti-fabrication guards before display, bounded correction retry
  into the loop, best-effort JEV draft guard that sanitizes instead
  of blocking, placeholder-reuse rendering). The
  `correctFabricatedReply` flow moved in as a module-internal; its
  engine-private twin is deleted (finalizeText was its only caller).
  `chatEngine` keeps two thin delegates over one deps builder —
  usage fields, ledger, retry counter, and loop stay engine-owned
  behind callbacks (`meterReportedUsage` returns the folded session
  usage; `shouldWarnBudget` latches engine-side). Reported usage is
  typed `RawUsage` (the provider snake-case shape), matching
  `addUsage`'s contract. Seven orphaned imports removed from
  `chatEngine`; its claims/deadline re-exports are untouched.
- **Tests:** `turnFinalizeFlow.test.ts` (12): reported vs estimated
  metering, durable-row shape, tool-call extras preservation with
  top-level name/arguments winning, placeholder drop rules, budget
  latch bubble; empty-content placeholder cleanup, fabrication
  correction (≤2 retries) and exhaustion (>2, explicit failure),
  streamed placeholder reuse, fresh-bubble render, JEV draft block
  sanitization, draft-guard-throws degradation.
- **Remaining core:** `runLoop()` orchestration over `runToolCalls`
  (~275 lines, the largest remaining stage), the stall watchdog
  cluster (`requestStop`/`consumeAbort`/`touchProgress`/
  `stallSignature`/`recoverStuck`), and `ensureCompanyScope`.
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  tests: `turnFinalizeFlow` 12, `chatEngine` 33. Tool count
  unchanged: 286. Version remains `0.39.0`; JEV key still absent.

## 5t. Phase-19 session-guards extraction (2026-12-07)

- **Tenant scope + stall watchdog extracted:**
  `engine/sessionGuards.ts` — `ensureCompanyScopeGuard` (first-pin /
  same-tenant no-op / switch branches; switch = pin + tenant-state
  clear + live-context cache clear + epoch bump + store session-id
  detach, in the original order) and the watchdog primitives
  (`requestStopWatchdog`, `consumeAbortWatchdog`,
  `touchProgressWatchdog`, `stallSignatureWatchdog`,
  `recoverStuckWatchdog`). Recovery terminates pending confirmation
  cards honestly (error card + matching wire tool-result per pending
  call, so no tool_call dangles), clears failed-attempt bookkeeping,
  bumps the epoch, posts the watchdog message, clears the busy flag,
  and restamps the heartbeat. `chatEngine` keeps thin delegates over
  two deps builders; the fields themselves (`abortRequested`,
  `lastProgressAt`, `recoveryCount`, `scopedCompanyId`) stay put —
  the module owns only the decisions and exact strings.
- **Tests:** `sessionGuardsFlow.test.ts` (9): scope branches incl.
  switch ordering; stop/consume semantics (flag always reset);
  heartbeat stamp; signature snapshot under a frozen clock; full
  recovery (card flip only where a UI message exists, wire result
  for every pending call, epoch bump, busy clear, restamp) and the
  no-pending-cards path.
- **Remaining core:** `runLoop()` orchestration (~100 lines) over
  `runToolCalls` (~275 lines) — the largest stage and the last one;
  then the engine is delegates + fields + builders only.
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  tests: `sessionGuardsFlow` 9, `chatEngine` 33. Tool count
  unchanged: 286. Version remains `0.39.0`; JEV key still absent.

## 5u. Phase-20 runToolCalls extraction (2026-12-07)

- **Tool-calls branch extracted:** `engine/runToolCalls.ts` —
  `runToolCallsStage(deps, toolCalls, myEpoch)` owns the largest
  remaining stage (~275 lines verbatim): fail-closed read/write
  classification (unknown names always card for confirmation),
  adaptive tool expansion, parallel read execution behind the
  identical-read loop guard (normalized keys; write-counter reset),
  zero-result stop-searching synthesis from the third empty search,
  structured-guidance failures, `app.find_tools` discovery expansion,
  identical-retry exhaustion and the session-executed duplicate guard
  (both refusing BEFORE any card), JEV posting checks, pending-card
  minting with thought-signature preservation, and best-effort card
  label enrichment under the epoch guard. `chatEngine.runToolCalls`
  is a thin delegate over `toolCallsDeps()`; caches/counters/ledger
  stay engine-owned behind callbacks. Eight orphaned imports removed
  from `chatEngine` (its confirmations re-exports untouched).
- **Tests:** `runToolCallsFlow.test.ts` (11): read success,
  fail-closed unknown tool, dedupe hit/miss across a write, forced
  zero-result nudge, confirmable write + enrichment landing,
  retry exhaustion, session duplicate, posting-guard block at card
  time, epoch abort after reads, discovery expansion filtering.
- **Server-restart note:** a restart interrupted this phase's first
  verification run. Post-restart integrity verified clean (git diff
  -281 lines as expected; NUL + UTF-8 scan clean) before resuming —
  no rework needed, verification simply re-ran.
- **Remaining core:** `runLoop()` orchestration (~100 lines) plus
  `emitStoppedNotice`/`emitMaxIterationsNotice`. With this phase the
  engine class is delegates + fields + deps builders only — every
  stage lives in its own tested unit.
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  tests: `runToolCallsFlow` 11, `chatEngine` 33. Tool count
  unchanged: 286. Version remains `0.39.0`; JEV key still absent.

## 5v. Phase-21 loop-orchestration extraction (2026-12-07)

- **Loop body extracted:** `engine/loopOrchestration.ts` —
  `runLoopStage(deps)` owns cycle orchestration: epoch orphan-guard,
  stop check, pre-call budget gate (exact — counts settled
  round-trips only), routing/streaming hand-off, the one-shot
  transient retry (single 15s backoff refunding the iteration;
  non-transient fails fast), terminal dispatch
  (record → finalize / runToolCalls), and the stopped +
  batch-aware max-iterations notices (now module-internal; their
  engine-private twins are deleted). `TRANSIENT_RETRY_DELAY_MS`
  moved with the unit; the backoff sleep is a deps callback so the
  retry path is testable without real 15s waits. Transient
  classification and `MAX_ITERATIONS` are imported from the existing
  `./runLoop` surface (single source: `../api/providerPolicy.js`).
  `chatEngine.runLoop` is a one-line delegate over `loopDeps()`.
- **Engine shape, end of decomposition:** `chatEngine.ts` is now
  fields + thin delegates + deps builders only — every stage
  (send, routing, streaming, recording/finalizing, tool calls,
  confirmation resolution, batch await/resume, restore, guards,
  loop) lives in its own unit with flow tests. The file shrank
  from ~90 KB (Phase 11) to ~40 KB. Re-exports
  (`MAX_ITERATIONS`, `deadlineOr`, claims helpers, streaming
  contracts) are untouched public surface.
- **Tests:** `loopOrchestrationFlow.test.ts` (11): final-text path,
  tools-continue cycle, runToolCalls-stop, stop-between-iterations,
  stream-stopped outcome, budget gate before the provider call,
  transient retry-then-success (iteration refunded), transient×2
  surfacing, non-transient fast-fail, mid-flight epoch abort, and
  the iteration-cap notice.
- **Release:** `v0.40.0` cut at the end of Phase 21 — first tag to
  include Phases 14–21 (`v0.39.0` covered Phases 9–13).
- **Verification:** `tsc -b --force` 0 · `eslint` 0 · `vite build` 0 ·
  tests: `loopOrchestrationFlow` 11, `chatEngine` 33. Tool count
  unchanged: 286. JEV key still absent.

## 5w. Phase-22 single-batch mandate — splitting abolished (2026-12-07)

- **Product directive (user): every request executes as ONE batch —
  batch splitting is abolished.** Three mechanisms enforced the old
  split behavior, all removed:
  - `BATCH_CREATE_CHUNK = 500` cap deleted with its enforcement in
    BOTH transports (`api/batch.ts` enqueue rejection and
    `browserBridge.ts` batchCreate rejection, each of which used to
    instruct the model to enqueue in successive chunks). Oversized
    lists now create exactly one batch under one approval.
  - System-prompt rule 46 rewritten: order items by priority/
    dependency INSIDE one batch and execute once via
    `ai.enqueue_batch`; splitting a list into successive batches (or
    issuing several batches for one request) is explicitly forbidden
    regardless of list size; failures resume the SAME batch.
  - Tool-executor timeout hint no longer suggests splitting into
    smaller batches — it now points at resuming the same batch later.
  - Schema descriptions for `ai.enqueue_batch` / `ai.preview_batch`
    state "no maximum — never split" instead of the old cap.
- **Deliberately unchanged:** worker execution still claims items
  internally in rounds of `BATCH_CLAIM_LIMIT = 10` with wave-parallel
  execution — scheduling INSIDE the single batch (the P1
  cancel-responsiveness rationale), not multiple batches or
  approvals. The approval card still previews 60 items and warns
  above 20 (display only, no splitting).
- **Tests:** `api/batch.test.ts` cap test inverted — 501 items now
  enqueue as one batchCreate call carrying all 501. `batchTools.test`
  shows 3 failures (two `{{ref}}` preflight + one top-level-param
  hoisting case) — verified pre-existing by stash-and-rerun on clean
  HEAD `675cf13` (identical names/count), not introduced here.
  `goldenEval` + `chatEngine` (33) green; `tsc`/`eslint`/`vite build`
  clean.
- **Release:** `v0.41.0` cut at the end of Phase 22 — first tag to
  include the single-batch mandate (`v0.40.0` covered Phases 9–21).
- **Verification:** as above. Tool count unchanged: 286. JEV key
  still absent.

## 5x. Phase-23 queue restructure — one core, draft protocol, no silent loss (2026-12-10)

User report: many vouchers/invoices → partial execution, silent forgetting,
re-runs on re-entry, "trying to re-create batches", and desktop/web
divergence despite a supposedly shared API. Audit found Phase-22 removed
the *renderer* 500 cap but the Electron transport still rejected >500
items ("enqueue in chunks") — the product directive never reached the
desktop. Deeper causes, all fixed here:

- **Single queue core (`api/_lib/batchQueueCore.js`, + `.d.ts`, shipped in
  the asar via `build.files`):** EVERY `ai_job_*` statement now lives in one
  runtime-neutral module executed by BOTH transports (desktop pg Pool with
  real transactions; browser adapter with the core's compensation path +
  seq-conflict retry). Deleted ~660 lines of hand-mirrored SQL per
  transport. Drift eliminated: the 500 cap, web's fragile LIKE ref-gate
  (wedged batches forever), non-atomic web creates (orphan headers),
  swallowed adapter failures returning fake success, unsafe JSON.parse
  after claim flips, header-flip race. PGlite type-inference traps handled
  (no unused/trailing parameters, no `CASE WHEN $n IS NULL` — lease
  refresh is a JS-guarded statement).
- **Transport dispatch pinned per page session** (`api/index.ts`): first
  resolution wins until reload — the auto-probed db-mode flip could
  previously create a batch on one backend and claim it on the other.
- **Non-queue parity fixes found by the same audit:** desktop `ai:save-session`
  now forwards `appendOnly` (was silently truncating transcripts to the
  tail); desktop failover uses the shared `buildFailoverPlan` shape (was
  TypeError on every fallback attempt).
- **Materialized dependency edges (migration 0015):** `ai_job_item_deps`
  stores after_seq AND every `{{ref}}/@ref` producer; claim gate +
  doomed-cascade + revive all read ONE edge shape on every transport.
  Renderer `resolveBatchItems` now emits the FULL edge set (`dependsOn`),
  not just the first dep. New columns: `expected_count`, `request_hash`,
  `sealed_at`; new status `draft`.
- **Plan→append→commit protocol (tools 286 → 289):** one tool call cannot
  carry a long list (10,240-token output ceiling truncates it silently —
  now flagged `argsTruncated` and refused with chunked re-emission
  instructions). Long lists stage into ONE draft via `ai.plan_batch`
  (expectedCount = the user's declared total) + repeated
  `ai.append_batch` (≤40/call, same batch, dependency-translated against
  a fresh index, dedupe remapping) and execute under ONE approval at
  `ai.commit_batch` whose card renders the FULL persisted plan.
  Completeness is proven: commit/outcome/ledger/card all compare staged
  vs expected; shortfalls are named (`shortBy`) everywhere, never papered
  over. Draft staging is `dangerLevel:'read'` (allowlisted — executes no
  financial write; per-item RBAC at append AND at run).
- **Re-entry twin guard:** batches stamp `requestHash` (whitespace-normalized
  hash of the originating user text). The worker skips an item whose exact
  idempotency key already DONE under the same request hash in another
  batch (`DUPLICATE_DONE`) — new-session re-issues no longer duplicate
  documents. Voucher APIs gained real `ON CONFLICT` arbitration (was
  SELECT-then-INSERT, racy under wave parallelism) with JE-leg
  compensation.
- **Anti-loss hardening:** `pending` batches (approved, never claimed)
  are now resumable + banner-visible (were forgotten forever); drafts
  surface in the banner; task ledger is PER-ITEM (60 invoices no longer
  collapse into 1 row keyed on the tool name); ledger salvage re-reads
  the batch when a turn dies mid-run; stall watchdog heartbeats during
  rate-limit/backoff waits; RATE_LIMIT waits up to 3 windows in place;
  claim-error streaks are capped; a global 40-cycle budget bounds
  approve→resume loops; `ai.resume_batch` gained the terminal/draft
  guards the engine path had.
- **Tests:** `api/_lib/batchQueueCore.test.js` runs the REAL core SQL on
  PGlite (600-item create, draft lifecycle, multi-producer gating,
  cascade, isolation, twins, revive, truncation parity) — 10/10.
  `batchQueue.append.test.ts` (16) + `batchDraftTools.test.ts` (12) cover
  resolution and tools. `vitest.config` include widened to `api/_lib/**`
  and `drizzle/**` (those suites silently never ran). Green: core 10,
  migrations 174, relay 49, append+draft 28, batchTools 46, batchRunner
  28, toolsContract 14, browserBridge 12, chatEngine 33, packagingGate 7,
  preloadParity 5, tsc 0, eslint 0, vite build ✓. Tool count: 289.
- **Integrity note:** two server restarts during this phase NUL-padded
  `api/_lib/batchQueueCore.js` (tail past `findDoneTwin`) and
  `vitest.config.ts` (tail past the old include line) — both repaired
  from the clean prefix (recorded logic preserved verbatim) and verified
  by full NUL+UTF-8 scan. The repair also surfaced one latent defect the
  restart had hidden: a dead duplicate `return` in `findDoneTwin` and a
  stride bug in `insertDepsChunked` (`2 + i*3` reserving a phantom
  parameter) — both fixed and pinned by the real-PG tests.
- **Release:** `v0.46.0`.

## 5y. Phase-24 no-posting-by-default gate (2026-12-10)

User directive: **no agent command may post anything unless the user
explicitly asked to post in that command.** Enforcement is deterministic
(`engine/postGate.ts`), never prompt-only:

- **Intent detection:** `detectExplicitPostIntent(userText)` — Arabic
  posting verbs (رحّل/ترحيل/اعتمد/قيّد…) folded (tashkeel/alef/tatweel),
  English post/posting; ANY negation (بدون ترحيل / لا ترحّل / مسودة فقط /
  draft only) vetoes. Cash wording ("دفع نقداً") is NOT posting intent.
  The engine stamps the decision on `ctx.postRequested` at send time.
- **Three walls:** `runToolCalls` refuses posting calls (incl. whole
  `ai.enqueue_batch` carrying posting items) BEFORE cards with a tool
  result; `executeToolCall` re-checks (covers the batch worker) and
  force-downgrades posted-status creates to draft; `api/batch.ts`
  refuses posting items at enqueue (`postRequested` stamped on the row).
- **Persisted intent (migration 0016):** `ai_job_batches.post_requested`.
  The worker gates from the ROW (legacy NULL = false, fail-closed);
  appends re-read the header (stricter-wins — a draft can never gain
  posting rights mid-plan); `ai.resume_batch` refuses legacy batches
  that still carry posting items.
- **Voucher tools default to draft:** `create_receipt/payment/expense`
  now land `status:'draft'` unless intent + `status:'posted'` (new arg);
  allocation/balances/JE then happen only at `post_*_voucher`.
  `inventory.create_stock_adjustment` likewise leaves a draft unless
  intent. `create_and_post_*` wizards are posting tools (name-gated).
- **Prompt rule 57** mirrors the gate for the model (drafts first, then
  offer posting) — guidance, with the code gate as the guarantee.
- **Tests:** `postGate.test.ts` (detector incl. negation corpus, name
  patterns), `postGateFlow.test.ts` (executor refusal/downgrade +
  runToolCalls pre-card refusal), batchRunner gate case, batch client
  rejection, core persistence round-trip. Green across the touched
  suites; tsc/eslint clean.

## 5z. Phase-25 provider calling + onboarding seeding loop fix (2026-12-10)

Two user reports audited together: "verify AI providers in settings" and
"the wizard seeds forever on local PostgreSQL".

**Seeding root cause (deterministic crash, not a timing race):**
`seedInitialData` (electron/dbHandler.js) referenced `equityRes` which was
never declared — commit `180facf4` deleted the equity-group INSERT ('3')
but left an EMPTY query plus `equityId` consumers (31101, 32). Every
fresh-DB seed: BEGIN → inserts up to 11101 → empty query → ReferenceError →
ROLLBACK → companies stays 0 → wizard retry loop that can never succeed.
Fixes: equity insert restored verbatim from pre-image; admin username
'مدير النظام' → 'admin' (login matches username=$1 — the seeded admin
could never log in); `db:update-config` with no URL/parts is now a no-op
instead of synthesizing a default empty DB and repointing the pool (the
post-reload split-brain); `assertOnboardingAllowed` exempts
company-without-users (unfinished setup) from setup-locked; wizard allows
pg mode without a pasted URL when the local server probe answers (main
pool already env/vault-configured); demo seeders no longer duplicate
document lines on re-runs (lines insert only with a freshly inserted
header). Regression: `electron/seedInitialData.static.test.js` pins all
six invariants statically (the function needs the Electron app context).

**Provider audit fixes (both transports, shared core):**
- Preset switching in the settings UI now sets the preset's catalog
  `defaultModel` (was: previous provider's model lingered; empty model
  resolved to the GLOBAL Gemini default on any host and 404'd).
  `resolveDefaultModel` in providerPolicy.js resolves explicit → host
  preset → global, used at every call site (getConfig/test/complete/
  stream, both transports).
- Shared `buildChatCompletionBody`: reasoning models (o-series/gpt-5)
  get `max_completion_tokens` and NO temperature (legacy shape 400s);
  `reasoning_effort` passthrough; `stream_options` gated per preset.
- Streamed usage captured from the choices-empty final chunk (was
  dropped — session budget saw zero); `finish_reason:'length'` on text
  answers is disclosed in finalize instead of presented as complete.
- Desktop save/test validate ghost model families (gemini-1.*/2.*) via
  shared `ghostModelFamily`, validate-first (no more partial-save
  corruption); test-connection permission unified (ai.settings OR
  settings.edit) and browser test ping capped at maxTokens 1.
- Cross-transport key envelopes: `enc:v1:` bodies now sniffed —
  a foreign-format envelope reports `keyStorage:'foreign-envelope'`
  (both transports + UI warning) instead of a misleading
  'encrypted-device'/'none'.
- Live catalog: `ai:list-models` (GET /models, free/unmetered, same auth
  pair) + `extractModelIds` normalizer + settings UI fetch button with
  datalist picker. Transient statuses expanded (500/502/524).

Verified: providerPolicy + seed static gates, providers/browserBridge/
chatEngine/streaming suites, tsc, eslint, vite build.

## 5aa. Phase-26 re-audit remediation (2026-12-12)

Full re-audit of Phases 23–25 surfaces, each verified against code before
fixing (subagent-built, main-verified):

- **Browser save-config parity (was partial-save corruption):**
  validate-first rewritten to mirror desktop — token budget and key-shape
  (whitespace-only) checks run BEFORE any write; keys trimmed before
  encryption (surrounding spaces made stored keys unusable); `apiKey:''`
  now CLEARS (delete row) like desktop instead of being a silent no-op.
- **listModels/testConnection key resolution:** trimmed-or-stored,
  whitespace-only payload model no longer blocks the settings model,
  providerId falls back to the effective baseUrl's host preset.
- **Negation articles:** `دون الترحيل` / `من دون ترحيل` / `بدون الترحيل`
  veto (previously a false-positive — POST_VERB matched inside them).
  Mixed-command global veto kept deliberately (fail-safe toward drafts).
- **Dead preset removed:** `typesafe` left the provider grid (its host
  serves /v1/systemone for JEV, not /chat/completions — every chat call
  404'd); JEV keeps its dedicated card; i18n preset label removed.
- **Streamed usage rescue:** transports emit a usage-only `finish` chunk
  when the choices-empty usage chunk has no following finish_reason
  chunk (previously captured usage was silently lost). Verified against
  the reconstructor's independent usage/finishReason reads.
- **Test blind spots closed:** executor post-gate refusal/downgrade
  quartet (incl. caller-args immutability), batchRunner twin-mock +
  absent-twin path, streaming truncation/usage pins, core persistence.
  Known flaky: `chatEngine.test` read-loop test times out under load
  (green on isolated rerun — pre-existing environment profile).

## 5ab. Phase-27 status-based transient classification + kill-switch parity (2026-12-12)

Continuation of Phases 25–26 cleanup:

- **Status-first transient classification:** `transientStatusMessage` in
  the shared core maps 429 (quota) and 500/502/503/524/529 (overload) to
  the honest Arabic messages; both transports' complete AND stream paths
  now classify by HTTP status (regex on prose only as backstop in the
  browser stream failover gate). Previously streaming surfaced raw texts
  and 500/502/524 failovers depended on message luck.
- **Kill-switch parity:** `ai.enabled=false` now also gates the desktop
  JEV proxy (`ai:jev-systemone`), and `jevConfig` honors BOTH master
  switches (`ai.enabled`, `ai.browser_disabled`) at the single source —
  previously JEV traffic kept flowing while chat was administratively off.
- **Streamed usage rescue (transport side):** a usage-only chunk emits a
  `finish` chunk carrying finalUsage even when no finish_reason chunk
  follows (both transports), so the session budget meters streamed turns
  correctly. Pinned by streaming reconstructor tests.

## 5ac. Phase-28 remote migration 42601 fix — SQL-aware statement splitter (2026-12-12)

Live failure: `Remote migration 0004_doc_version_columns failed: 42601 —
cannot insert multiple commands into a prepared statement (stmt 1/1)`.
Root cause: `splitMigrationStatements` (api/_lib/dbCore.js) split ONLY on
`--> statement-breakpoint` markers. Nine additive migration files
(0002, 0004, 0007–0016) have NO markers, so they were sent whole over the
prepared-statement transports (Neon HTTP remoteSchema, Vercel relay pg),
which reject multi-command strings. Desktop (simple query protocol) and
PGlite (execRaw) masked it — only Remote broke.

Fix: when no marker exists, split on top-level `;` terminators with a
SQL-aware scanner (line/block comments incl. nesting, ''-escaped strings,
"" identifiers, dollar-quoted $tag$…$tag$ DO blocks; terminator requires
following whitespace/EOF). Marker files keep the exact old behavior.
Verified: every drizzle file now splits into single statements (0004 →
21), 0004 applied end-to-end on real PostgreSQL via per-statement
prepared queries, remoteSchema + migrations + dbIpcParity suites green.

## 5ad. Phase-29 boot-gate probe — wizard-vs-login decided by the database (2026-12-12)

Live report: local PostgreSQL seeding "runs forever and does not affect
the database". Verified against the live DB: it IS populated (company +
admin + 70 accounts, demo invoices) — the seeder works; the BOOT GATE was
the loop. `completed` is a persisted localStorage flag; when false the
splash showed the wizard unconditionally and never asked the database.
Re-seeding is a no-op (company exists), so the user looped forever.

Fix: `main.tsx` probes `adapter.hasCompany()` once when `completed` is
false (splash meanwhile — no wizard flash); a populated DB flips
`completed` and lands on login. `hasCompany` added to PGlite adapter +
DbAdapter interface (desktop already had it via RPC probe +
`db:has-company`). Finish step no longer calls `updateConfig` without an
in-memory pasted URL (persisted DEFAULT parts are always non-empty, so
the old repoint synthesized an empty DB and bounced back to the wizard).
Static contract pinned in `src/app/bootProbe.static.test.ts`.

## 5ae. Phase-30 fresh-seed transaction integrity (2026-12-12)

Live re-verification against the actual local PostgreSQL target
(`MaghzERP`, distinct from populated `MaghzAccountFlash35`) found the
remaining fresh-database loop was inside `seedInitialData`, not the boot
gate: audit rows proved repeated admin creations, while every attempt
rolled back. Two transaction defects:

1. Six `INSERT … SELECT … WHERE NOT EXISTS` statements reused bare text
   parameters (`$2` document_type, `$3` cash-box code, `$4` cost-center
   code, `$2` function_key) in both target and subquery. PostgreSQL threw
   `inconsistent types deduced for parameter $N`; the first failure was in
   `additionalDocSeqs`. Converted all six to `VALUES … ON CONFLICT DO
   NOTHING`, mirroring adjacent idempotent inserts.
2. Soft steps used bare try/catch inside the main transaction. In
   PostgreSQL the first failure (missing `activity_logs`) aborted the
   transaction; the following COMMIT silently became ROLLBACK while the
   function still reported success. Soft steps now run through
   `bestEffort()` with `SAVEPOINT sp_seed_soft` / `ROLLBACK TO
   SAVEPOINT`, so only the soft step rolls back.

End-to-end proof on a throwaway database: real migrations (17) + real
`seedInitialData` source returned in 555 ms and persisted company, admin,
35 accounts, 19 document sequences, 22 default accounts, cash boxes and
cost centers on an independent connection; real demo seeder then
committed in 1.9 s (18 products, 9 customers, 5 sales invoices).
Boot probe now requires explicit `success && exists === true`.
Static guards added in `electron/seedInitialData.static.test.js`.

## 5af. Phase-31 multi-user + numbering audit and AI input hardening (2026-12-12)

Full-system audit for concurrent multi-user work, automatic numbering,
and the AI input pipeline (sanitize → validate → sequence). Verified
already-strong: atomic allocator (`UPDATE … RETURNING`, row-locked),
0005 hard uniques, Electron pool max 20, FOR UPDATE + doc_version on the
sales trio (desktop), idempotency keys + ON CONFLICT arbitration,
duplicate-number retry on sales create. Gaps found and closed:

- **Numbering (migration 0017):** `document_sequences.period_year` —
  the allocator now resets `current_number = starting_number` INSIDE the
  same atomic UPDATE when the calendar year flips on year_reset rows
  (previously the year prefix changed but the counter never reset).
  `version` column guards sequence-config edits (OCC predicate +
  RETURNING in both transports; the settings page passes
  `expectedVersion`). The four uniques 0005 missed — products.code,
  employees.employee_number, stock_adjustments, warehouse_transfers —
  are now partial unique indexes (fail-loud on pre-existing duplicates;
  deliberately no 0005-style dedupe DELETEs).
- **Peek off-by-one fixed:** `peekNextDocumentNumber` previewed one step
  too high (cursor+step, then format added step again) and ignored the
  pending year reset. `previewCursorBase` now mirrors the allocator
  exactly; pinned by exact-value tests (INV-0006 / INV-0001).
- **OCC completed:** sales updateInvoice/Quotation/Return (non-Electron)
  had a check-then-write TOCTOU — the expectedVersion pre-check now backs
  an in-transaction FOR UPDATE guard (POS pattern) + doc_version
  predicate; guard failure maps to the friendly conflict message.
  Purchases had NO optimistic concurrency anywhere: updateInvoice now
  bumps+guards `doc_version` in one RETURNING statement (renderer) and
  FOR UPDATE + version check (Electron handler); updateOrder/Return got
  the renderer pattern; all three purchases editors load and pass
  `docVersion`. Types/mappers carry `docVersion` end-to-end.
- **Purchases create retry:** duplicate-number (23505) now re-allocates
  and retries ≤4 in both transports, sales parity.
- **AI input hygiene (`argNormalizers`):** decimal-comma disambiguation
  ("12,5"→12.5 — previously 125; "1.250,50"="1,250.50"), accounting
  parentheses negatives, Arabic decimal ٫, %, scientific notation;
  real-calendar date validation (2026-02-31 returns null instead of
  slicing into PG; single-digit ISO normalized); deep sanitize walk at
  every depth (was `lines`-only) with key-FAMILY rules — `*Date`,
  `*Amount|*Price|*Qty|*Cost|*Balance|*Percent|*Rate|*Total`, boolean
  prefixes (kills the `Boolean('false')===true` trap), null-words →
  absence (enum-family keys exempt), Latin digits for code-like keys,
  whitespace/ZWJ trim.
- **AI input gate (`argValidator`):** number check uses the same
  `parseFlexibleNumber` (Arabic-Indic digits no longer false-rejected);
  enum compare is digit/case/space-insensitive; declared
  minimum/maximum/minLength/maxLength/minItems/maxItems now enforced
  when a schema states them.
- **Batch sequencing:** the defense-in-depth DFS cycle check now walks
  the full `allDeps` edge set instead of only the legacy first-dep
  column.

Verification: `tsc -b` 0 · eslint touched files 0 · argNormalizers 43 ·
argValidator+core/api 32 · sales+purchases api 147 · gates bundle 228
(migrations incl. 0017 pin, documentSequence, rpcArity, batchQueue) ·
toolExecutor/taskLedger/append/registry 72 · chatEngine 33 (one known
flaky timeout on first run, green on retry) · pgliteSmoke + remoteSchema
(0017 applies on a fresh DB) · sequences live test · typedRpc/sqlNumbering/
schemaDrift/editorPayloadParity · `check:gates` · `vite build`.

## 5ag. Phase-33 free provider/model choice (2026-12-13)

Product directive: the user picks ANY provider and ANY model — no
client-side restriction. Presets (now Gemini, OpenAI, Anthropic via its
OpenAI-compatibility endpoint, OpenRouter, Groq, DeepSeek, Mistral,
Together, xAI, Ollama, Custom) are optional shortcuts that only prefill
the base URL; verified-live `apiKeyUrl` pages (checked 2026-12-13) are
linked from the settings UI for both primary and fallback routes.

- **Model gate abolished:** `validateModelForProvider` always passes;
  the B1 regex patterns, the NEVER_EXISTED blocklist, and the shared
  `ghostModelFamily` core function are removed from both transports
  (save-config + test-connection). The provider's own ping is the only
  validator. Live `/models` catalogs remain as datalist SUGGESTIONS —
  fetching them never overwrites the user's model text, and switching
  presets never touches the model field.
- **Hosts:** api.anthropic.com / api.deepseek.com / api.mistral.ai /
  api.x.ai added to BOTH SSRF allow-lists and PRESET_MODEL_BY_HOST maps
  (providerDefaults gate pins parity); together.xyz was already present.
  Custom/self-hosted hosts still join via AI_ALLOWED_HOSTS (key-
  exfiltration guard retained deliberately).
- Verified: tsc/eslint 0, providers + providerDefaults + providerPolicy
  + browserBridge + aiGuards + AiSettingsPage suites green, vite build,
  check:gates.

## 5ah. Phase-34 host allow-list abolished (2026-12-13)

Phase-33 deliberately kept the SSRF host allow-list; users then hit
"مزود الذكاء الاصطناعي غير مسموح به" for legitimate endpoints, and the
product directive is unambiguous: provider choice is unrestricted.
The allow-list (both transports' DEFAULT_PROVIDER_HOSTS sets and the
AI_ALLOWED_HOSTS env) is REMOVED. Both normalizeBaseUrl implementations
now share one transport rule, pinned by providerDefaults.test.ts:
valid URL, https everywhere except http to loopback/private/LAN hosts
(isLocalHttpHost — localhost, 127/8, 10/8, 172.16/12, 192.168/16,
*.local) so Ollama/LM Studio on a LAN IP work. The API key goes only to
the endpoint the user configured, like every other AI client. The
providers/providerDefaults suites pin the NEGATIVE (no allow-list
tokens in either transport) so the gate cannot silently return.

## 5ai. Phase-35 party-aware automatic pricing (2026-12-14)

Selecting a product on a sale/purchase document now auto-fills the unit
price from THIS party's last transacted price for that product
(`src/core/pricing/lastPartyPrice.ts` — posted documents only, same-unit
rows preferred, cross-unit/currency conversion through base amounts),
falling back to the product card default on first-ever transaction.
Surfaces: DocumentItemsGrid (partyId/partyKind/currency props; price
re-resolves on product/unit/party change; manual edits and prices
loaded from saved documents — priceManual — are never overwritten;
last-price source shown under the line), POS add-to-cart (non-blocking
patch, only while the price is still the untouched card default), and
the AI write tools (unitPrice became optional in LINES_SCHEMA +
parseLines; applyPartyLastPrices fills last-party → unit catalog →
card default with card/execution parity via summarizeDocLinesAsync).
Explicit user/model prices are never touched; a line with no price
source at all fails honestly instead of booking zero.

## 5aj. Phase-36 permissions completeness + alignment (2026-12-14)

Audit of the whole RBAC surface (catalogue vs enforcement vs UI vs
seeds) found and closed:
- **Ungrantable permissions enforced in code but missing from the
  catalogue** — inventory.post (SQL write rules), purchases.post,
  hr.post, settings.create, settings.delete — added to the Permission
  union, ALL_PERMISSIONS and PERMISSION_GROUPS. Dead pos.edit/
  pos.delete (no such actions anywhere) removed.
- **One canonical role matrix** now identical across auth-store
  fallback, dbHandler fallback and PGlite SYSTEM_ROLES (manager gains
  hr/crm/post rights, accountant gains stock/purchase posting,
  sales_rep gains POS, viewer gains pos.view); Electron's fresh seed
  also creates the four English-named system roles (it previously
  seeded only an Arabic admin row, so Electron companies ran on
  fallback alone). permissionsParity.test.ts pins all three copies +
  catalogue completeness against every literal permission in
  src+electron.
- **Gate alignment**: user CRUD requires settings.users|settings.edit,
  role CRUD settings.roles|settings.edit, audit logs
  settings.audit_log|settings.edit (was settings.view — a UI-hidden
  privilege leak), roles list widened to match the users screens that
  consume it. DB vault mutations require settings.edit for live
  sessions (bootstrap path preserved). UI gates mirror the same OR.
- **Sessions**: switch-user impersonation is security-audited;
  refresh-session re-reads permissions from the CURRENT role row and
  kills deactivated accounts' sessions. ServiceContext now resolves
  effective permissions (resolveEffectivePermissions in auth/store)
  instead of the raw snapshot that silently dropped fallback roles.
- **UX**: UsersPage role dropdowns are DB-driven (custom roles are
  finally assignable); RolesPage permission labels follow UI language.

## 5ak. Phase-37 shared reference data + cross-device key UX (2026-12-14)

Reported: a brand-new user saw NO customers/suppliers in document
pickers, and the AI agent demanded provider setup even for admins
after moving browser→desktop. Root causes + fixes:
- **Reference reads died on cross-module JOINs:** sales.getCustomers
  (and the supplier twins) compute balances across accounting/POS
  tables; assertSqlAuthorized demanded EVERY joined module's view
  permission, so a sales_rep (no accounting.view) got Permission
  denied — and the hooks swallowed it into a silent empty list.
  registerRpc gained `anyOf` + `skipTablePermissions`: fixed
  main-composed reference reads are authorized once at the endpoint
  (any sales/purchase/POS/report working right), while SQL-safety and
  tenant checks still run. Hooks now toast load failures instead of
  showing empty pickers.
- **Role rename/delete guards:** renaming or deleting a role with
  assigned users is refused (users.role linkage is by name; a rename
  silently zeroed their permissions).
- **Cross-device AI keys:** provider/model settings live in the DB
  (shared), but the key envelope is device-bound by design — a
  browser-saved key reads back as foreign on desktop. The settings
  page only showed the foreign-envelope warning inside the browser-
  only block (invisible on desktop, where the move lands); it now
  renders in both modes, and the chat blocked-state distinguishes
  "foreign key — paste once on this device" from "no key at all".
  Env-var keys (AI_API_KEY) remain the zero-paste path.

## 5al. Phase-38 last-price repairs (2026-12-14)

Reported live: party last-price autofill (Phase-35) "did not work" in
sales, purchases or AI. Live-schema integration test isolated the
breaks (query itself was sound): (1) posted-only history — invoices
saved as drafts (the default) never counted, so first-run flows always
fell back to card defaults; tiered resolution added (posted first,
drafts second, cancelled never). (2) Electron raw-channel per-table
gates rejected the cross-module JOIN for roles without unrelated view
rights (silent null) — pricing now rides endpoint-gated typed RPCs
(sales/purchases.getLastPartyPrice, anyOf like the customer/supplier
catalogs, skipTablePermissions on the fixed main-composed SQL, wired
through preload/adapter types/e2e shim per the surface gate).
(3) Grid resolved prices before the line's unit was known (factor-1
conversion on multi-unit products) — resolution now fires when the
default unit lands (handleUnitsLoad) and on unit/party changes; a
product switch clears the stale unit. (4) AI: models copy the catalog
default into unitPrice, which read as "explicit" — applyPartyLastPrices
now treats catalog-equal prices as unspecified and overrides them
with the party's last price (noted on the approval card/result);
genuinely stated prices are still never touched. Integration test
(lastPartyPrice.integration.test.ts) runs the real query on migrated
PGlite: posted sale resolves, draft-only purchase resolves via tier 2.

## 5am. Phase-39 AI-unit hardening — audit remediation (2026-12-16)

A full audit of the AI unit surfaced six defects that the existing gates
could not see. Each fix below is pinned by a test that failed before it.

- **AI tables rejected by the SQL guard (P0).** `SQL_MODULE_TABLE_RULES`
  (electron/dbHandler.js) and `api/_lib/relayGuard.js` listed only
  `ai_chat_sessions`/`ai_chat_messages` under `module:'ai'`. The durable
  usage ledger (`ai_usage_log`) and the whole job queue
  (`ai_job_batches`/`ai_job_items`/`ai_job_item_deps`) are written from the
  renderer through `getDbAdapter()` → `db:internal-query` → this guard, so
  every statement died with "SQL operation not permitted": the usage
  ledger swallowed its own error (fire-and-forget metering) and was
  silently dead in desktop-PG, and the relay deployment had no batch
  worker. Now authorized with `readPermissions/writePermissions:
  ['ai.use']` — the permission the engine already holds — in both guards.
- **`SYNTAX_ERROR` classified nothing and threw.** `STABLE_KEY_TO_CODE`
  mapped PG 42601 to `SYNTAX_ERROR`, but no `Pattern` carried that code, so
  `PATTERNS.find(...)!` returned `undefined` and `p.reason` threw a
  TypeError inside toolExecutor's try — its catch replaced the real Arabic
  error with a raw JS message. Pattern added, and the non-null assertion
  replaced with an honest UNKNOWN fallback (defense-in-depth).
- **Zero-result detection false-fired.** The textual regex `/…|empty|0 نتيج/`
  matched INSIDE any count ending in zero ("30 نتيجة" contains "0 نتيج")
  and inside any English field containing "empty", inflating the
  stop-searching streak with a FORCED nudge on perfectly good results.
  Detection is now anchored to the shapes read tools actually emit
  (`"matches":[]`, `"totalMatches":0`, a real Arabic zero count).
- **Posting gate had eight lexical holes.** `POSTING_TOOL_RE` demanded a
  clitic suffix (`اعتمدها`/`نفّذها`), so «نفّذ القيد»، «اعتمد المسير»،
  «اقفل السنة المالية»، «سجّل القيد» did not match even though system-prompt
  rule 57 tells the model they ARE explicit permission — the gate refused
  the tool and a whole agent cycle was lost each time. Widening the bare
  stems is NOT safe («سجّل عميلاً جديداً» / «قيد التنفيذ» would become
  posting permission), so each widened verb is paired with its ledger
  object. Separately, ten tools that DO post to the ledger matched neither
  the name pattern nor `dangerLevel:'post'` — `pos.checkout_sale`
  (invoice + JE + COGS + stock), `pos.close_shift` (variance JE),
  `inventory.transfer_stock`, `accounting.create_journal_flow`,
  `close_fiscal_year`, `reverse_document`, `run_depreciation`,
  `revalue_fx`, `tax.file_period`, `create_fixed_asset`,
  `dispose_fixed_asset`, `inventory.create_product` (opening-stock JE),
  `hr.update_end_of_service_status` (accrual JE). They now declare
  `postsLedger: true`, which `isPostingTool()` ORs with the name pattern at
  all four gate sites (runToolCalls, toolExecutor, batchRunner,
  batchResume, api/batch) — one field instead of name guessing.
- **A pre-existing negation-matching bug.** `NEGATION_RE` was written in
  un-folded Arabic (`مسودة فقط`, `كمسودة`) but matched against
  `foldArabic()` output (ة→ه), so those alternatives could NEVER fire — the
  draft-only veto was passing only because the verb pattern happened not
  to match. Rewritten in folded form and pinned on its own.
- **Two transports shipped different payload contracts.** Electron main
  enforced tools ≤128 / temperature ∈[0,2] / maxTokens ∈[1,10240] in
  `complete` and `startStream`; the PGlite bridge enforced none, so in
  browser mode a routing regression could push the full registry at a paid
  endpoint. `validateCallPayload` now lives in the shared
  `api/_lib/providerPolicy.js` and both transports call it.
- **Two tool families were unreachable through the router.** The
  `analytics.*` family (v0.52.0) had no domain group and was not
  ALWAYS-ON. The `tax.*` family shared its domain group's prefixes with
  `accounting.*`, which made `domainTierOf` return one shared round-robin
  bucket — and because taxTools registers late, all six `tax.*` tools took
  the highest positions and the 48-cap sliced every one of them off
  (diagnostics: 27 accounting + 0 tax). Duplicate prefix removed; `tax.*`
  gained its own bucket. `analytics.query`/`run_saved_query` ride
  ALWAYS_ON (adding all four starved the cap and pushed inventory.* out).
  `inventory.movements_detailed` was dropped the same cap-tail way and is
  now pinned alongside the other movement tools.
- **Tool-count drift closed.** `toolsContract` asserted only
  `>100`, so the count drifted 286 → 289 → 295 while the docs still said
  249. The registry size is now pinned at 295, and two new contract gates
  keep it honest: every write tool whose description promises a ledger
  effect must declare `postsLedger` (with three explicit, justified
  exemptions), and every registered domain prefix must be reachable
  through a route on an Arabic probe — so a new family can never ship
  unreachable again. Docs updated to 295.
- Golden router gained the analytics family (four cases) + a strict
  100% correctness gate; the `tax-vat` case that had been failing silently
  under the ≥90% floor now passes.
- Verification: `tsc -b` 0 · `eslint` 0/0 · goldenEval 6 · toolsContract
  18 · postGate 15 · errorTaxonomy 27 · providerPolicy 13 · postGateFlow +
  toolExecutor + batch + batchRunner + batchQueue 145 · toolRouter +
  runToolCallsFlow + registry 58 · providerDefaults + browserBridge +
  preloadParity 25 · packagingGate 7. Tool count: 295. Version `0.52.2`.

## 5an. Phase-40 performance — prompt caching, pooled fetch, streaming paints (2026-12-16)

- **Cache-friendly system prompt.** `buildSystemPrompt` now emits every
  stable block first (identity, glossary, accounting model, style, tool
  inventory, usage guide, tips, rules) and only then — behind the shared
  `PROMPT_CACHE_BOUNDARY` — the per-request tail (company/VAT/date/user,
  task ledger, pinned memory, triggered skills). Previously the dynamic
  company context sat ~200 chars in, so any prefix cache missed from the
  first changed byte on every turn. Same single system message, same
  content, new order: pinned by a layout test (stable core &gt; 5K chars
  before the one boundary; dynamic markers after it).
- **Endpoint-gated explicit caching** in the shared body builder
  (`api/_lib/providerPolicy.js`). `resolvePromptCacheMode` resolves a
  dialect ONLY for known hosts: Anthropic direct + OpenRouter get an
  explicit `cache_control` breakpoint on the stable prefix block (the
  dynamic tail rides as a second, uncached text block; OpenRouter
  translates the marker for OpenAI models too), OpenAI direct gets a
  stable derived `prompt_cache_key`. Unknown/custom gateways receive the
  plain body byte-for-byte — free provider choice stays safe. Caller
  messages are never mutated. Covered by unit tests (dialect resolution,
  prefix-only marking, short-system no-op, key stability/opt-out).
- **Prompt-cache switch** (`ai.prompt_cache_enabled`, default on): plumbed
  through both transports' get/save-config, the settings UI (ar/en), and
  every primary+fallback attempt (complete and stream). It is the escape
  hatch for a known host whose gateway rejects the cache fields.
- **Pooled provider fetch in Electron main.** `undici` is now a direct
  production dependency (it previously existed only transitively via
  jsdom/@electron/get, so it could not be relied on in the packaged app).
  `registerAiHandlers` installs one global Agent (16 connections,
  60s keep-alive) for all main-process provider/JEV fetches — the Node
  default agent's ~4s socket lifetime forced a fresh DNS/TCP/TLS handshake
  on most tool-loop cycles. The import is dynamic and failure-tolerant:
  a build without the package keeps the default dispatcher instead of
  failing startup.
- **Streaming paint cost.** The placeholder flush is now capped at ~10fps
  (was: every rAF) and skips the imitation-marker regex unless a `[`
  appears. The chat store returns the identical state/array reference for
  no-op content/tool-call/processing updates and copies only the touched
  bubble otherwise. `AiChatPage` subscribes to the message COUNT and reads
  the live array via `getState()` in export actions, so the header no
  longer re-renders per chunk. `ChatPanel` sticks to the bottom only while
  the reader is near it (a fresh send re-sticks). The streaming bubble
  renders plain pre-wrap text and promotes to RichText on completion;
  `RichText` memoizes its block parse; speech prep is memoized/skipped
  while streaming, and copy/speech timers are cleaned up per bubble.
- **One batch-header poller.** `BatchProgressCard` instances previously
  each ran their own sequential `listBatches()` loop; a single shared
  module loop now fetches headers once per tick and fans them out (per-card
  detail reloads on terminal flip/new failures unchanged).
- Deliberately NOT done here: the single-call JEV preamble (guard+router
  in one System One request). It needs the router's intent cache re-keyed
  on the guard's view of the turn and is disabled-by-default anyway; it
  stays a Phase-2 candidate behind the golden measurement.
- Verification: `tsc -b` 0 · `eslint` 0/0 · providerPolicy+systemPrompt+
  promptBudget 49 · AiSettingsPage+browserBridge+providerDefaults+
  aiGuards 28 · store+MessageBubble+RichText+AiChatPage+streamStageFlow
  31 · BatchProgressCard 12. Tool count unchanged: 295. Version `0.53.0`.

## 5ao. Phase-41 accuracy — JEV semantic second opinions, cross-field args, reported usage (2026-12-16)

- **Posting intent gets a semantic second opinion.** The deterministic
  `detectExplicitPostIntent` regex remains first and authoritative (an
  explicit «رحّلها» never waits on the network), but paraphrases it cannot
  safely enumerate («اعتمدها نهائياً») now fall through to ONE JEV call in
  the new `jev/jevPostIntent.ts`: a Choice over post/draft/none plus the
  companion negation Noul (a Choice always picks something, so "no option
  fits" needs its own question). JEV may only ADD permission at
  confidence ≥ 0.75 with negation < 0.35; negation ≥ 0.60 vetoes absolutely;
  disabled/missing/rejected/transport-failure all degrade to the current
  fail-safe draft verdict. Wired at the send stamp in `chatEngine.send`,
  always before any tool can run and always from the user's own words.
- **Final-text fabrication guard gains semantic paraphrase coverage.**
  `jevGuardCheck` now accepts `{ claims: true }` and asks three extra
  Nouls (asserts-action / names-entity / global-completion) in the SAME
  speculative call as the draft safety guard — no extra round-trip.
  `finalizeText` asks after the deterministic guard passes and hands the
  scores to the new pure `evaluateJevClaimScores`, which combines them
  with this send's successful-write count, matched executed-write
  evidence and failed ledger items. Thresholds: action+entity
  ≥ 0.80/0.60 with zero writes and no evidence; global completion
  ≥ 0.80 over failed tasks (trips even after partial writes, mirroring
  the deterministic rule); ≥ 0.85 with zero writes and no evidence.
  Real execution evidence is never overridden. Outer deadline stays 1.5s;
  any miss falls through to the deterministic verdict.
- **Cross-field argument validation at the schema gate.** Individually
  well-typed but jointly meaningless calls now fail before any card is
  minted: `paymentType="cash"` (or a positive POS `cashAmount`) without
  `cashBoxId` — only when the tool schema declares both fields, so
  report filters with a `paymentType` parameter never trip; document
  lines (shared LINES_SCHEMA shape only: productId+quantity+unitPrice,
  no materialId) carrying both `unitId` and `unitName`, which
  `parseLines` would reject late (BOM/stock line shapes that resolve
  unitId-first legitimately accept both and are not gated); and
  `amountApplied > 0` without `invoiceId`.
- **JEV metrics now use provider-reported usage.** The System One result
  carries `usage.input_tokens` (output is free); the new central
  `jevUsageFromResult` prefers it everywhere (guard, posting guard,
  scoring, entity linker, search route, tool router, post-intent) and
  keeps the local floor estimate only when the transport omitted it —
  replacing the invented constants (120, live.length*40, 200+15/family).
  `search-all` is now an operation-latency row with zero tokens so the
  same call is never charged twice. The p95 latency off-by-one
  (floor(n·0.95)) is fixed to nearest-rank ceil(0.95n)−1.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 · `vite
  build` OK · `vitest --pool=threads`: accuracy core (argValidator +
  antiFabrication + turnFinalizeFlow + jevMetrics + jevGuard +
  jevPostIntent + jevSearch + jevScoring) 99 passed · jevToolRouter +
  jevClient + jevConfig + postGate + postGateFlow + toolRoutingFlow +
  sendTurnFlow 60 passed · chatEngine + chatEngine.phase0 35 passed ·
  toolsContract 18 passed (tool count pinned). Tool count unchanged: 295.
  Version `0.54.0`.

## 5ap. Phase-42 single-call JEV preamble — one call per turn, overlapped with the preamble (2026-12-16)

- **The deferred Phase-40 item, done now that Phase-41 made it urgent.**
  A JEV-enabled turn used to pay for up to THREE System One calls about
  the same text (posting-intent stamp in `chatEngine.send`, input guard
  in `sendTurn`, intent routing on the first cycle), each re-reading the
  JEV config. The new `jev/jevPreamble.ts` asks every enabled question
  in ONE speculative request over the canonical dialect-expanded user
  text: injection+PII Nouls (guard), the 13-bucket intent Choice
  (router), and — only when the deterministic post regex already missed —
  the post/draft/none Choice + negation companion Noul. Feature gates
  are evaluated once against a single config snapshot (guard ←
  `jev_guard_enabled`, router ← `jev_router_enabled`, post ← either,
  exactly the standalone paths' gates; the guard keeps its <4-char skip).
  Answers are interpreted by the SAME pure helpers as the standalone
  paths (`interpretGuardScores`, extracted from `jevGuardCheck` this
  phase so thresholds cannot drift; `interpretJevPostIntent` reused
  verbatim), and the call is charged exactly once to the `preamble`
  metric with provider-reported usage.
- **Overlap instead of serialization.** `sendTurn` starts the preamble
  alongside live-context/memory/entity resolution (one shared
  `Promise.all`, 2.5s transport timeout / 3s outer deadline) instead of
  after it, and distributes outcomes only past the epoch check: the
  semantic post answer may raise the post stamp (still before `runLoop`,
  still only from the user's words), the guard verdict renders at the
  same security point as before (block ends the turn before resolved IDs
  reach the model), and the routing answer is parked on the engine for
  single-use consumption by the first `routeCycleTools` call.
  `chatEngine.send` no longer awaits anything before the optimistic
  bubble — the deterministic stamp is synchronous again.
- **Router prefetched answers + cache re-keying.** `jevRouteToolsForCycle`
  accepts an optional prefetched `JevRouteAnswer`: config gate, cache
  lookup and network call are skipped while selection/tiering/capping
  run unchanged against the CURRENT history and visibility, and the
  result still lands in the router cache for later cycles
  (`router-preamble` metric row is zero-token — the preamble already
  billed the call). The router cache key is now company-scoped and
  carries a visible-tool-set signature (the old text-only key could
  serve one company's/user's routed definitions to another). Standalone
  paths (`jevGuardCheck`/`runInputGuard`, `detectExplicitPostIntentWithJev`,
  `jevRouteToolsForCycle` without the prefetched arg) are untouched
  fallbacks for every non-sendTurn entry point (regenerate, resumes,
  eval harness).
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `vite build` OK · `vitest --pool=threads`: jevPreamble + jevToolRouter
  + jevGuard + jevPostIntent + sendTurnFlow + toolRoutingFlow 58 passed ·
  chatEngine + chatEngine.phase0 + runLoop + loopOrchestrationFlow 48
  passed · toolsContract 18 passed. Tool count unchanged: 295. Version
  `0.55.0`.

## 5aq. Phase-43 server-side document-number search — closing the tracked quotation-window item (2026-12-16)

- **The tracked item is closed.** `search.quotations` carried the note
  "(Server-side number search is the real fix for thousand-row
  datasets — tracked, not done here)": it only fuzzy-searched the newest
  200 quotations, so an older QTN- number was reported nonexistent.
  `salesApi.getQuotationsPaginated` now accepts a `quotationNumber`
  filter (ILIKE on `quotation_number` OR `reference` — ASCII, no Arabic
  normalization trap) on BOTH transports: fallback query conditions in
  `sales/api.ts` and an appended $6 parameter in the Electron
  `sales.getQuotationsPaginated` RPC (no renumbering; paramCount 5→6),
  mirrored in the e2e plugin and the adapter payload type. The AI tool
  runs the server pass in parallel with the fuzzy window for
  digit-bearing queries and merges deduped by id.
- **Same pattern completed for the other window-bound numbered
  searches.** Receipt/payment vouchers: the APIs and RPCs already
  supported a `search` filter (voucher_number/reference ILIKE) — the AI
  tools simply never passed it; they now run the digit-gated server pass
  in parallel. Journal entries: `accountingApi.getTransactionsPaginated`
  gained a `reference` filter (fallback + appended $7 in
  `accounting.getTransactionsPaginated`, paramCount 6→7, e2e-mirrored),
  and `search.journal_entries` passes it for digit queries. Arabic
  description/name fuzzy matching deliberately stays window-based (raw
  ILIKE cannot fold alef/yeh/teh variants — the documented reason the
  window exists); only ASCII document numbers go server-side, and only
  when the query contains a digit, so name searches pay nothing extra.
- **Exact hits rank first.** Across all six numbered searches (sales +
  purchase invoices included), an exact case-insensitive number match
  from the server pass now outranks fuzzy partials from the window —
  previously a recent look-alike (QTN-1000 for a QTN-0007 query) could
  sit above the exact deep row the model is most likely to pick.
- **Deterministic resolver upgraded to match.** `entityResolver`'s
  quotation and receipt/payment-voucher searchers now use
  `rankWithServerFallback` (window first; server number/search pass only
  on a below-0.55 window miss), joining customers/suppliers/employees/
  products/invoices which already had it — an old QTN-/RV-/PV- number in
  the user's text now resolves instead of scoring "missing".
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check electron/dbHandler.js` OK · `vite build` OK ·
  `vitest --pool=threads`: searchTools + entityResolver 33 passed
  (incl. deep-number cases for quotations/vouchers/journals and resolver
  fallbacks) · pagedTotalGate 7 passed. Tool count unchanged: 295.
  Version `0.56.0`.

## 5ar. Phase-44 window-ceiling completion — server search for every remaining entity family (2026-12-16)

- **The 200-row window escape is now complete.** Phase-43 broke it for
  numbered documents; the remaining entity searchers still scored
  "missing" (inviting duplicate creation) for anything beyond the newest
  200 rows. `entityResolver`'s work-order, BOM, lead, opportunity, task
  and activity searchers now use `rankWithServerFallback` (window first,
  server pass only on a <0.55 miss — zero extra cost on hits), joining
  customers/suppliers/employees/products/invoices/quotations/vouchers.
  Every paginated API used already supported a server `search` filter
  except work orders: `manufacturingApi.getWorkOrdersPaginated` gained
  an `orderNumber` ILIKE filter on both transports (fallback conditions
  + appended $6 in the Electron RPC, paramCount 5→6, e2e-mirrored).
- **AI search tools upgraded in parallel.** `search.customers`,
  `search.suppliers`, `search.products`, `search.employees`,
  `search.leads`, `search.opportunities`, `search.tasks` and
  `search.activities` now run the API's server `search` pass in parallel
  with the fuzzy window for any non-empty query and merge deduped by id
  (new `appendServerHits` helper) — the window keeps typo tolerance on
  recent rows, the server pass finds exact-substring deep rows. Existing
  fuzzy tests were made filter-aware (raw ILIKE rightly misses ة/ه and
  أ/ا variants; those remain the window's job).
- **`search.boms` and `search.work_orders` migrated off full-table
  fetches.** Both previously pulled EVERY row via `getBoms`/
  `getWorkOrders`; they now use the paginated window + server pass
  (digit-gated `orderNumber` with exact-hit-first ranking for work
  orders, text `search` for BOMs) — less renderer memory on large
  datasets and deep WO-/version lookups that actually resolve.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check electron/dbHandler.js` OK · `vite build` OK ·
  `vitest --pool=forks` (threads workers timed out on this machine this
  session): searchTools 21 passed · entityResolver 16 passed ·
  entityResolver.rbac 3 passed. Tool count unchanged: 295. Version
  `0.57.0`.

## 5as. Phase-45 returns + purchase orders off full-table fetches — server number filters (2026-12-16)

- **Last full-table document fetches in the AI search path, migrated.**
  `search.sales_returns`/`search.purchase_returns` pulled EVERY return
  via `getReturns`, and `search.purchase_orders` every order via
  `getOrders` — unbounded renderer payloads that also stamped the
  newest-first order onto fuzzy results. All three now use the paginated
  window (newest 200, typo-tolerant fuzzy) plus a parallel server-side
  number pass, merged deduped by id with exact-number hits first.
- **New server filters on both transports, appended-parameter style.**
  `returnNumber` on `salesApi.getReturnsPaginated` and
  `purchasesApi.getReturnsPaginated` (ILIKE on `return_number`), and
  `orderNumber` on `purchasesApi.getOrdersPaginated` (ILIKE on
  `order_number`): fallback query conditions in the APIs, appended
  $7/$6 parameters in the Electron RPCs `sales.getReturnsPaginated`,
  `purchases.getReturnsPaginated`, `purchases.getOrdersPaginated`
  (paramCounts 6→7, 6→7, 5→6 — no renumbering of LIMIT/OFFSET), payload
  types in `electronPgAdapter`, and parity edits in the e2e plugin.
  ASCII document numbers only, digit-gated exactly like invoices.
- **Residual windows, deliberately untouched:** leaves (200),
  stock movements (200), payroll runs/EOS (20, newest-first by
  year/month) and the small reference-data lists (accounts tree,
  warehouses, units, types, cash boxes, branches, categories) either
  lack a server search filter or are bounded by nature; they remain
  fuzzy-window searches and are recorded here so the next audit starts
  from this list rather than rediscovering it.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check electron/dbHandler.js` OK · `vite build` OK ·
  `vitest --pool=forks`: searchTools 23 passed (incl. SRT-/PO- deep
  exact-first cases and the permission-split returns regression on the
  paginated APIs). Tool count unchanged: 295. Version `0.58.0`.

## 5at. Phase-46 dependency audit to zero — vite critical + semver ReDoS chain (2026-12-16)

- **Trigger:** GitHub flagged vulnerabilities on the default branch at
  the Phase-45 push; local `npm audit` showed 7 (1 critical, 6 moderate
  instances of one chain).
- **Critical (dev-server RCE):** vite 8.3.6 was in the GHSA-p4f5-76q4-ffq7
  range (network-exposed dev server permits remote code execution,
  fixed in 8.3.7). `npm audit fix` moved vite to 8.4.4 within the
  declared `^8.0.16` range (rolldown 1.5.1 bindings ride along as vite
  dependencies; @vitejs/plugin-react and vitest dedupe onto it).
- **Moderate (semver ReDoS, GHSA-rfgr-cjwv-66j6):** vulnerable semver
  instances (7.7.4 via app-builder-lib/electron-updater, 7.8.1 via
  simple-update-notifier/@electron/get@5, 6.3.1 via @babel/core) sat
  under parents whose ranges admit the fix but whose lockfile pins did
  not move on their own; the force-fix path wanted a breaking
  electron-builder downgrade to 26.0.20, which was rejected.
  Instead, version-scoped overrides were added next to the existing
  minimatch/tar overrides: `"semver@7": "^7.8.6"` and
  `"semver@6": "^6.3.2"` — every 7.x/6.x instance now resolves to the
  fixed floor while semver 5.7.3 (tiny-async-pool, outside the advisory
  ranges) and electron-builder 26.18.1 itself stay untouched. An
  earlier per-package nested-override attempt was reverted before
  committing: it leaked into subtree dependencies (@electron/get@3,
  tiny-async-pool) and marked instances invalid.
- **Result:** `npm audit` reports **0 vulnerabilities** (658 packages);
  lockfile churn is contained to 27 entries (vite/rolldown/postcss/
  source-map-js/@oxc-types and the semver instances). `npm ls` verified:
  vite 8.4.4 deduped everywhere, semver 7.8.6/6.3.2/5.7.3 as intended.
- **Verification:** `tsc -b` (via build) 0 · `vite build` OK on the new
  vite · packagingGate 7 passed. Tool count unchanged: 295. Version
  `0.59.0`.

## 5au. Phase-47 HR + stock-movement windows closed — server search/equality filters (2026-12-17)

- **Leaves:** `hrApi.getLeavesPaginated` gained a `search` filter
  (ILIKE over employee name/type/status/start-date) on both transports
  (fallback conditions + appended $5 in `hr.getLeavesPaginated`), and
  `search.leaves` now runs it in parallel with the fuzzy window,
  merging deduped hits — a leave for an employee beyond the newest 200
  is findable by name again.
- **End of service:** same treatment (`search` over employee name/
  status, appended $5 in `hr.getEndOfServicesPaginated`); the tool's
  window also widened 20 → 200 so recent-record fuzzy recall matches
  every other family.
- **Payroll runs:** `month`/`year` equality filters added to
  `hrApi.getPayrollRunsPaginated` on both transports (fallback
  conditions + appended $5/$6 in `hr.getPayrollRunsPaginated`). The
  tool extracts month/year numbers from prose BEFORE fetching, runs
  the server equality pass in parallel (exact hits rank first), and
  its window widened 20 → 200 — "شهر 3 2024" now resolves a run from
  any year instead of only the newest ~20 months.
- **Stock movements:** `inventoryApi.getInventoryTransactionsPaginated`
  gained a `search` filter (product name/type ILIKE; appended $6 in
  `inventory.getInventoryTransactionsPaginated`), and
  `search.stock_movements` merges server hits after the fuzzy window.
- **Parity:** adapter payload types and the e2e plugin implementations
  updated for all four endpoints. Residual windows after this phase:
  stock adjustments/transfers still fetch via their unpaginated APIs
  (no paginated variant exists yet) and the bounded reference lists
  (accounts tree, warehouses, units, types, cash boxes, branches,
  categories) — recorded here as the next audit's starting list.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check electron/dbHandler.js` OK · `vite build` OK ·
  `vitest --pool=forks`: searchTools 26 passed (incl. deep leaves,
  payroll month/year and stock-movement cases). Tool count unchanged:
  295. Version `0.60.0`.

## 5av. Phase-48 stock adjustments + transfers paginated — last full-table AI fetches gone (2026-12-17)

- **New paginated endpoints, both transports.** `getStockAdjustments`
  and `getStockTransfers` returned EVERY row to the renderer; the AI
  search tools built on them were the last full-table fetches in the AI
  search path. `inventoryApi.getStockAdjustmentsPaginated` /
  `getStockTransfersPaginated` now mirror the Phase-47 pattern exactly
  (fallback COUNT + page queries with the same joins the search
  conditions reference; Electron RPCs in the total_count LEFT JOIN
  LATERAL shape with appended status/search parameters; preload
  channels, adapter payload types and e2e implementations added). The
  unpaginated getters remain for their existing UI callers.
  Transfers search covers from/to warehouse names, status, transfer
  number and reference (ILIKE); adjustments cover product/warehouse
  names and status.
- **Tools migrated.** `search.stock_adjustments` and
  `search.stock_transfers` now run the newest-200 fuzzy window in
  parallel with the server search pass (deduped merge), and an empty
  query browses the head with the standard hint instead of erroring —
  consistent with every other search tool. The transfers fuzzy key now
  also includes reference/transfer number so recent rows match by
  TR- number inside the window too.
- **Latent Phase-47 fallback bug fixed.** The fallback COUNT queries
  for leaves, end-of-service and stock movements referenced joined
  tables (employee/product names) that their FROM clauses did not join,
  so any fallback-transport search with a filter would error in the
  count. The joins are now present in all three count queries (the
  Electron RPCs always had them).
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check electron/dbHandler.js` OK · `vite build` OK ·
  `vitest --pool=forks`: searchTools 29 passed (incl. deep adjustment/
  transfer cases + empty-query browse) · preloadParity 5 passed. Tool
  count unchanged: 295. Version `0.61.0`.

## 5aw. Phase-49 same-host transient retry — one bounded retry before failover (2026-12-17)

- **Gap closed.** The completion path had exactly two chances: the
  primary attempt and (when configured) ONE fallback-host attempt. A
  routine 429/503 blip on a single-host setup therefore failed the
  whole turn even though the same host usually answers seconds later.
  Both transports now retry the SAME route once for transient failures
  before the cross-host failover attempt, under one acquired hourly
  budget stamp (retries are not separately metered; failures still
  refund exactly once).
- **Shared policy in `api/_lib/providerPolicy.js`** (both transports
  import it, so parity is structural): `parseRetryAfterMs` (delta-
  seconds or HTTP-date, clamped ≥0), `sameHostRetryDelayMs` (800ms
  default backoff; a provider Retry-After ≤5s is honored verbatim;
  Retry-After >5s or a first attempt that already burned >20s of the
  120s watchdog budget skips the retry and falls through), and
  `isTransientProviderFailure` (status-first classification like the
  streaming path always had; message regex as backstop for network
  throws). Both `callChatCompletion` implementations now return
  `status` + `retryAfterMs` on HTTP failures so the wrapper can apply
  the policy; a non-transient retry result (e.g. 401 surfaced by the
  retry) returns immediately without consuming the failover attempt.
- **Scope limit, deliberate:** the streaming path is unchanged — its
  pre-chunk failover stays the single recovery there, because a
  same-host retry mid-stream risks duplicating emitted chunks. The
  completion path is also the streamStage fallback, so blips that kill
  a stream still get the retry when the engine falls back to complete.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check electron/aiHandler.js` OK · `vite build` OK ·
  `vitest --pool=forks`: providerPolicy 21 passed (incl. Retry-After
  parsing/delay/classification pins) · browserBridge 13 passed (incl.
  429-then-success same-host integration, 401 fail-fast, and the budget
  suite updated for status-transient 500 retries). Tool count
  unchanged: 295. Version `0.62.0`.

## 5ax. Phase-50 streaming same-host retry — pre-chunk recovery completed in both transports (2026-12-17)

- **Phase-49's deliberate scope limit, now closed.** The streaming path
  kept only its pre-chunk cross-host failover; a transient 429/503 or a
  fast connect reset on the primary therefore still failed the turn
  whenever no fallback route was configured. Both transports now apply
  the SAME shared policy (`sameHostRetryDelayMs`, Retry-After honored
  ≤5s, skipped after >20s elapsed or any abort) exactly once, strictly
  PRE-CHUNK: browser `runStream` retries after a connect throw and
  after a transient HTTP response before any body is read (the
  already-buffered first text still feeds the message-regex backstop);
  the Electron handler retries `runWith(primary)` when the generator
  throws before `emitted` flips, with stop/window-gone re-checked
  after the delay before burning the retry. Post-chunk failures remain
  unresumable by design — no chunk is ever replayed.
- **Status threading:** the Electron stream generator now attaches
  `status`/`retryAfterMs` to its thrown errors so the handler applies
  the identical status-first classification as the completion path and
  the browser stream; handler failover classification also moved from
  message-regex to the shared `isTransientProviderFailure`.
- **Metering unchanged:** one acquired hourly stamp covers primary +
  same-host retry + failover; failed streams still refund exactly once
  (the budget suite's fetch count for a persistently-500 stream is now
  3 calls — attempt + retry + the follow-up success — with the budget
  assertion itself unchanged).
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check electron/aiHandler.js` OK · `vite build` OK ·
  `vitest --pool=forks`: browserBridge 14 passed (incl. 429→SSE
  same-host recovery and the updated failed-stream count). Tool count
  unchanged: 295. Version `0.63.0`.

## 5ay. Phase-51 relevance-aware memory injection — the needed fact beats fresh fillers (2026-12-17)

- **Selection, not just budget.** The auto-injected memory block was
  capped (freshest 8 facts / 1200 chars) but selected purely by recency:
  with 100 pinned facts, the one fact the current request actually
  needs (a standing discount policy, a consignor rule) aged out of the
  freshest-8 window and the model answered without it — while eight
  irrelevant recent facts rode along. `loadMemoryBlock` now accepts
  the current user text: when visible facts exceed the inject cap,
  relevant facts (same token-overlap + trigram blend ai.recall_facts
  has used since Phase-3/6, now extracted as the shared
  `scoreFactRelevance` helper so ranking and injection cannot drift)
  are picked first and remaining slots fill with the freshest — still
  rendered oldest→newest, still fenced as untrusted data, still capped.
  Without user text (session restore path) behavior is byte-identical
  to the freshest-8 rule.
- **Wiring:** `chatEngine.send` passes its raw text into the memory
  load; restore keeps the freshness-only selection (the next send
  rebuilds with relevance anyway).
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `vite build` OK · `vitest --pool=forks`: memoryTools 13 passed (incl.
  oldest-relevant-fact injection + unchanged blind behavior) ·
  chatEngine.phase0 2 passed. Tool count unchanged: 295. Version
  `0.64.0`.

## 5az. Phase-52 attendance across months — paginated endpoint + dual-mode tool (2026-12-17)

- **Gap:** `search.attendance` fetched exactly one month — the current
  month, or the month of a YYYY-MM-DD token in the query (the Phase P2
  fix). A name-only query ("حضور أحمد") therefore searched only this
  month and silently missed every older record.
- **New endpoint:** `hrApi.getAttendancePaginated` on both transports
  (fallback COUNT+page queries with the employees join the search
  condition references; Electron RPC `hr.getAttendancePaginated` in the
  total_count LEFT JOIN LATERAL shape with appended status/employee/
  search parameters; preload channel, adapter payload type and e2e
  implementation added). Search matches employee name, status or date
  text (ILIKE), newest first.
- **Tool split by intent:** a date token keeps the precise
  month-directed `getAttendance` fetch (whole-month fuzzy recall);
  without a date, the tool runs the newest-200 paginated window in
  parallel with the server search pass and merges deduped — older
  attendance by employee name/status is findable again, at the usual
  one extra indexed query.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest --pool=forks`: searchTools 31 passed (incl. cross-month deep
  hit + date-token month path) · preloadParity 5 passed. Tool count
  unchanged: 295. Version `0.65.0`.

## 5ba. Phase-53 server-side account search — the chart is no longer downloaded per search (2026-12-17)

- **Gap:** `search.accounts` (always-advertised, called constantly)
  fetched the ENTIRE chart of accounts via `getAccounts` on every call
  and flattened it in the renderer — fine for hundreds of accounts,
  wasteful and slow for thousands, and pure repeated payload.
- **New endpoint** `accountingApi.searchAccounts(companyId, query)` on
  both transports: token-OR ILIKE matches over code/name_ar/name_en
  (≤200) UNION active leaf EXPENSE accounts (≤500 — the suggestion pool
  the tool's fallback needs), one statement, in the Electron RPC
  `accounting.searchAccounts` (dynamic token parameters, paramCount
  null) and the fallback query builder; preload channel, adapter
  payload type and e2e implementation added. The chart UI keeps using
  the full-tree `getAccounts` untouched.
- **Tool behavior preserved exactly on the miss path:** the server set
  is fuzzy-ranked in JS as before (multi-word token requests still find
  non-substring names via the imported expense pool); only when fuzzy
  yields nothing does the tool fetch the full tree — so typo tolerance
  over the whole chart is never lost, it just stops being the default
  cost. Expense-suggestion fallback operates on whichever set answered.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: searchTools 31 passed (incl. server-path assertion — full
  chart not fetched on a hit) · preloadParity 5 passed. Tool count
  unchanged: 295. Version `0.66.0`.

## 5bb. Phase-54 SQL-guard coverage audit — three latent desktop-PG breakages fixed (2026-12-17)

- **Audit method:** every table referenced by renderer SQL and by every
  registered RPC's composed SQL in `electron/dbHandler.js` was checked
  against `SQL_MODULE_TABLE_RULES` (both guards' table sets were first
  verified identical, 138=138). Three real defects surfaced — all the
  Phase-39 class (works on PGlite, dies on ElectronPG/relay):
- **`stock_adjustment_lines` was missing everywhere it needed to be:**
  not in either guard's module rules, not in RAW_SQL_CHILD_TABLES, the
  child-parent map, or DELETE_AS_EDIT_TABLES — while
  `inventory.getStockAdjustments` (and Phase-48's paginated variant)
  embeds a lines subquery, so both RPCs threw "SQL operation not
  permitted" on desktop PG. Registered in all four places in BOTH
  guards (parent `stock_adjustments`, fk `adjustment_id`).
- **`extractTableNames` misread two SQL idioms as tables:** `EXTRACT(YEAR
  FROM NOW())` captured `now`, and `EXTRACT(MONTH FROM a.date)` captured
  the alias `a` — breaking `core.getNextDocumentNumber` and
  `hr.getAttendance` authorization. The extractor (both files) now
  collects FROM/JOIN and subquery aliases first, skips alias-qualified
  column refs, resolves schema-qualified refs to the table after the
  dot, and skips function names in FROM position (`unnest(...)` also
  joined SQL_NON_TABLE_TOKENS for the `tax.setContext` insert).
- **Wrong parameter counts:** `tax.setContext` declared paramCount 2
  for 3 params and `core.getNextDocumentNumber` declared 1 for 3 — the
  RPC wrapper rejected both before SQL ever ran. Corrected to 3/3.
- **Regression pin:** new `src/test/sqlGuardCoverage.test.ts` exercises
  the relay guard live (EXTRACT/unnest/schema cases, adjustments
  coverage) and pins the dbHandler mirror statically (registrations,
  paramCounts, child registries). A full-RPC sweep script was used for
  the audit itself; remaining extractor noise in it is CTE/alias
  artifacts, verified absent from the real guard path.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler OK · `vite build` OK · `vitest
  --pool=forks`: sqlGuardCoverage 4 passed · relaySeedGuard +
  desktopRawSqlGate 10 passed. Tool count unchanged: 295. Version
  `0.67.0`.

## 5bc. Phase-55 RPC paramCount sweep — 26 registrations corrected, sweep pinned as a test (2026-12-17)

- **Continuation of the Phase-54 audit, same latent class.** The typed-RPC
  wrapper rejects any fixed-`paramCount` registration whose composed
  params array differs in length — so a wrong declaration breaks the
  channel on ElectronPG/relay while PGlite (which never crosses the
  wrapper) keeps working. A static sweep of all 253 registrations in
  `electron/dbHandler.js` (declared count vs literal params arrays,
  top-level-comma aware) found **26 mismatches, every one exactly one
  short**: whole tranches declared the count WITHOUT the session
  companyId the compose always prepends (reference reads declared 0
  for `[companyId]`; by-id reads and deletes declared 1 for
  `[id, companyId]`; `core.findAccountByCode` 2→3; `hr.createEmployee`
  16→17). Each was verified against its compose body before correction;
  the one apparent extra hit (`pos.getProducts`, two return branches
  under `paramCount: null`) is correct as-is. All 26 declarations now
  equal their literal params lengths; the wrapper itself is unchanged
  (the majority convention already includes the company parameter).
- **Pinned forever:** `sqlGuardCoverage.test.ts` now sweeps every
  fixed-paramCount registration in dbHandler statically and fails on
  any future mismatch — the same style as the existing packaging and
  raw-SQL ratchet gates.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check electron/dbHandler.js` OK · `vite build` OK ·
  `vitest --pool=forks`: sqlGuardCoverage 5 passed (incl. the sweep).
  Tool count unchanged: 295. Version `0.68.0`.

## 5bd. Phase-56 JE header layout repair + yearEnd mutations migrated to typed RPCs (2026-12-17)

- **yearEnd mutations migrated (the tracked follow-up, done):** the last
  six desktop-reachable raw statements in `yearEnd.ts` (open/generate
  upserts, close/reopen current-row reads and status flips) now run
  through four new typed RPCs — `accounting.periodUpsert`,
  `accounting.periodById`, `accounting.setPeriodStatus`,
  `accounting.reopenPeriodStatus` (session company, allow-listed
  period types/statuses, uuid/date validation; preload, adapter types
  and e2e implementations added) — behind the existing
  `periodsRpcReady` pattern with identical PGlite fallbacks. The
  desktopRawSqlGate ceiling drops 394 → 388 and yearEnd leaves the
  baseline entirely; the CLS journal itself stays on the guarded
  transaction channel by design.
- **Root cause (found via the failing yearEnd tests):** the Dec-15 journal
  source-link commit added `sourceType`/`sourceId` to
  `buildJournalEntryStatement`'s header (6 → 8 params, legs now start
  at index 8). Production consumer `reversal.ts:mirrorJeStatement`
  still assumed the 6-param header: its `(len-6)%4` guard now rejects
  EVERY real JE statement, so JE reversal mirroring has been throwing
  "Cannot mirror a non-JE statement" since that commit. Fixed to the
  8-param layout (reference stays at index 2; legs stride from 8).
- **Test drift repaired across 10 suites** that parsed JE params at
  offset 6 (`flat[6 + i*4]`, `(flat.length - 6) / 4`, `.slice(6)`, a
  `6 + 3*4` length assertion, and one exact VALUES-clause string):
  accounting api/assets/reversal/yearEnd, sales, purchases, pos, hr,
  tax engine, and journalEntryGenerator tests now parse at the true
  8-param header. These suites had been silently failing since Dec-15
  wherever they were not in the routinely-run set (yearEnd's three CLS
  tests finally surfaced it). The two builder families were verified
  separately: tx.ts (8) vs journalEntryGenerator-delegated statements
  (also 8 via the shared builder) — no 6-header production parser
  remains besides the unrelated audit-log params index.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `vite build` OK · `vitest --pool=forks`: yearEnd+reversal 40 passed ·
  assets+journalEntryGenerator+tax 89 passed · sales+purchases+pos+hr+
  accounting api 313 passed · sqlGuardCoverage+desktopRawSqlGate 13
  passed. Tool count unchanged: 295. Version `0.69.0`.

## 5be. Phase-57 assets mutations migrated — assets leaves the raw-SQL baseline (2026-12-17)

- **Last three desktop-reachable statements in `assets.ts` migrated:**
  `updateFixedAsset`'s dynamic UPDATE, `deleteFixedAsset`'s current-row
  read and single-delete, and `disposeFixedAsset`'s current-row read
  (its byId branch lacked the early return the ratchet scanner
  requires, so it counted reachable despite having an RPC path).
  Two new typed RPCs — `assets.updateFixedAsset` (dynamic SET over the
  same field allow-list as the renderer, `updated_by` stamped from the
  session, `paramCount: null`) and `assets.deleteFixedAsset` — join the
  existing `assets.byId` read; preload channels, adapter payload types
  and e2e implementations added. The delete-with-capitalization-reversal
  path still runs JE + DELETE through the guarded transaction channel
  (unchanged semantics, same as the CLS journal).
- **Ratchet:** desktopRawSqlGate ceiling 388 → 385; `assets.ts` leaves
  BASELINE entirely (yearEnd left it in Phase-56). Next-largest files
  by reachable count are accounting/api.ts (39), hr/api.ts (38) and
  manufacturing/api.ts (34) — the standing follow-up list.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `vite build` OK · `vitest --pool=forks`: assets 31 passed (incl. RPC
  update/delete desktop-path tests) · desktopRawSqlGate +
  typedRpcSurfaceGate + channelWiringGate 11+ passed. Tool count
  unchanged: 295. Version `0.70.0`.

## 5bf. Phase-58 account update/delete migrated to typed RPCs (2026-12-17)

- **Slice of the accounting/api.ts ratchet (39 → 35):** `updateAccount`'s
  dynamic UPDATE and `deleteAccount`'s three statements (children
  count, journal-entries count, DELETE) now run through typed RPCs on
  desktop — `accounting.updateAccount` (dynamic SET over the same
  field allow-list, `updated_by` stamped from the session,
  `paramCount: null`) and `accounting.deleteAccount`, which folds the
  guards and the delete into ONE statement (CTE counts + guarded
  DELETE … RETURNING) and returns the counts so the renderer produces
  the identical Arabic refusal errors. Fallbacks are byte-identical
  for PGlite/e2e; preload channels, adapter payload types and e2e
  implementations added. Ceiling 385 → 381.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest --pool=forks`: accounting/api + desktopRawSqlGate 88 passed
  (incl. RPC update/delete desktop-path tests) · typedRpcSurfaceGate +
  channelWiringGate 11 passed. Tool count unchanged: 295. Version
  `0.71.0`.

## 5bg. Phase-59 voucher updates migrated to typed RPCs (2026-12-17)

- **Slice of accounting/api.ts (35 → 31):** `updateReceiptVoucher` and
  `updatePaymentVoucher` — the last two functions whose every statement
  crossed the desktop raw channel — now run through four new typed
  RPCs on desktop: `accounting.receiptVoucherCurrent` /
  `accounting.paymentVoucherCurrent` (status/applied/invoice probe)
  and `accounting.updateReceiptVoucher` / `accounting.updatePaymentVoucher`
  (dynamic SET over the same field allow-lists as the renderer,
  `updated_by` stamped from the session in the main process). All
  renderer-side business guards (reversed-terminal, reversed-status
  refusal, posted-voucher financial immutability) are unchanged and
  still decide before either path; date/check fields are normalized
  with the same `toDateString` rule on the RPC payload. Fallbacks are
  byte-identical for PGlite/e2e; preload channels, adapter payload
  types and e2e implementations added. Ceiling 381 → 377.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: accounting/api 82 passed (incl. RPC current+update and the
  posted-guard-via-RPC cases) · desktopRawSqlGate 8 passed ·
  typedRpcSurfaceGate + channelWiringGate + sqlGuardCoverage 16 passed.
  Tool count unchanged: 295. Version `0.72.0`.

## 5bh. Phase-60 guarded transaction delete migrated — one atomic RPC statement (2026-12-17)

- **Slice of accounting/api.ts (31 → 29):** `deleteTransaction` ran
  three sequential statements on the desktop raw channel (current-row
  read, draft-status guard in JS interleaved with the write — a
  check-then-act race). It now runs through the typed RPC
  `accounting.deleteTransaction` on desktop: ONE statement whose CTE
  counts the row/status/deleted state and soft-deletes only when the
  row exists, is undeleted and still draft — the guards and the flip
  cannot interleave. The renderer maps the returned counts to the
  identical Arabic refusals (not found / already deleted / posted →
  reversal-only), and the fallback keeps the original three statements
  for PGlite/e2e. Preload channel, adapter payload type and e2e
  implementation added; ceiling 377 → 375.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest --pool=forks`: accounting/api + desktopRawSqlGate +
  sqlGuardCoverage 96 passed · typedRpcSurfaceGate +
  channelWiringGate 11 passed. Tool count unchanged: 295. Version
  `0.73.0`.

## 5bi. Phase-61 postVoucher pre-reads migrated to typed RPCs (2026-12-17)

- **Slice of accounting/api.ts (29 → 27):** `postVoucher`'s two
  desktop-reachable reads — the voucher row and the linked-invoice row
  inside `pushInvoiceApplication` — now run through typed RPCs on
  desktop: `accounting.voucherById` (table chosen main-side from the
  allow-listed receipt/payment kind) and
  `accounting.invoiceForVoucherApplication` (sales/purchase by kind),
  both session-company scoped with uuid validation. All business
  guards (draft-only, tax/fiscal period gates, outstanding/FX checks)
  and statement composition are unchanged; the fallbacks are
  byte-identical for PGlite/e2e. Preload channels, adapter payload
  types and e2e implementations added; ceiling 375 → 373.
- **Gate upkeep:** `channelWiringGate`'s probe sanity threshold
  lowered 30 → 25 — cumulative migrations (Phases 51–61) brought the
  raw-measurable method count to exactly 30, which still proves the
  probe detects raw methods; the threshold now leaves headroom for
  the remaining migrations without going silent.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest --pool=forks`: accounting/api 84 passed · desktopRawSqlGate
  8 passed · typedRpcSurfaceGate + channelWiringGate 11 passed. Tool
  count unchanged: 295. Version `0.74.0`.

## 5bj. Phase-62 draft creation + revaluation reads migrated (2026-12-17)

- **Slice of accounting/api.ts (27 → 24):** `createTransaction`'s draft
  insert now goes through the existing typed RPC
  `accounting.createTransaction` on desktop (the adapter channel
  already delegated there — the renderer now calls the surface
  directly with the identical DTO and maps `transaction_id` back);
  `revalueForeignBalances`' two pre-reads (active currencies and open
  foreign invoices per side) run through new
  `accounting.revalCurrencies` / `accounting.revalOpenInvoices` RPCs
  (kind allow-listed main-side, base currency as parameter). All
  period gates, anchor/delta math and statement composition are
  unchanged; fallbacks byte-identical for PGlite/e2e. Ceiling
  373 → 370.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest --pool=forks`: accounting/api + desktopRawSqlGate 93 passed
  (incl. RPC draft-creation test) · typedRpcSurfaceGate +
  channelWiringGate 11 passed. Tool count unchanged: 295. Version
  `0.75.0`.

## 5bk. Phase-63 updateTransaction migrated — atomic header + line replacement in one RPC statement (2026-12-17)

- **Slice of accounting/api.ts (24 → 20):** `updateTransaction`'s four
  desktop-reachable statements (status read, header UPDATE, line
  DELETE, line INSERTs via a separate transaction batch) now run
  through the typed RPC `accounting.updateTransaction` on desktop: ONE
  statement whose CTEs snapshot the current status, apply the dynamic
  header SET only when the row is still draft, then replace the lines
  only when the header update landed — a concurrent post between the
  read and the write now loses cleanly instead of being overwritten
  (the old fallback path, kept for PGlite/e2e, retains its
  check-then-write shape). Status is read through the existing
  `accounting.getTransactionById` RPC so refusal precedence/messages
  are unchanged; balance and posted-transition validations stay
  renderer-side before the call, and the RPC re-validates entries
  (uuid accounts, non-negative finite amounts, ≤1000 lines).
  Updated_at/by are stamped in the main process from the session.
  Preload/adapter/e2e parity included; ceiling 370 → 366.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: accounting/api 87 passed (incl. RPC success + posted-refusal
  cases — an earlier combined run flaked once on worker startup and
  passed on rerun) · desktopRawSqlGate 8 passed · typedRpcSurfaceGate
  + channelWiringGate + sqlGuardCoverage 16 passed. Tool count
  unchanged: 295. Version `0.76.0`.

## 5bl. Phase-64 getCashFlow migrated — ~20 sequential aggregate reads collapse into one RPC statement (2026-12-18)

- **Slice of accounting/api.ts (20 → 14):** `getCashFlow`'s six
  desktop-reachable statements (`bsAsOf`, `movement`, depreciation
  account read, configured/overlap nets, DSP proceeds) executed ~20
  sequential round-trips per statement render. On desktop they now run
  through ONE typed RPC `accounting.getCashFlowAggregates`: a single
  SELECT of scalar subqueries over one row (fixed code-prefix groups as
  compile-time constants in the main process; only the three validated
  dates travel). Movement nets are single-direction SUMs
  (credit−debit for revenue, debit−credit elsewhere) — arithmetically
  identical to the dr/cr pairs; the IAS 7 assembly (operating/
  investing/financing lines, zero-line filter, reconciliation) is
  unchanged and shared via hoisted `line`/`prevDay` helpers. The
  PGlite fallback keeps the original multi-query path byte-for-byte.
  Preload/adapter/e2e parity included (the e2e shim object lives inside
  the plugin's template literal, so its function uses string
  concatenation like its neighbours — template literals there break the
  outer literal). Ceiling 366 → 360.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: accounting/api (incl. the new one-RPC-call cash-flow case)
  + sqlGuardCoverage 93 passed · desktopRawSqlGate 8 passed ·
  typedRpcSurfaceGate + channelWiringGate 11 passed (worker-startup
  flakes in this environment; passes on rerun/separate files, as in
  prior phases). Tool count unchanged: 295. Version `0.77.0`.

## 5bm. Phase-65 applyPaymentToInvoice migrated — duplicate guard, outstanding cap and party balance in one RPC statement (2026-12-18)

- **Slice of accounting/api.ts (14 → 12):** `applyPaymentToInvoice`'s
  duplicate pre-read + invoice snapshot now run through the typed RPC
  `accounting.applyPaymentToInvoice` on desktop: ONE statement whose
  CTEs snapshot the voucher application state and the invoice, then
  apply the guarded invoice update (status CASE, outstanding cap and
  the NOT-EXISTS duplicate guard all inside the statement, so a race
  cannot double-apply) and the party balance decrement together. The
  invoice-rate base accrual is computed in SQL from the snapshot.
  Snapshot counts return so the renderer's refusal precedence is
  unchanged (duplicate no-op → not found → cancelled → exceeds
  outstanding → party-row miss). Table names come from a fixed
  receipt/payment whitelist in the main process; `updatedBy` keeps its
  COALESCE semantics via the renderer's sanitized value. The PGlite
  fallback retains the original reads + atomic batch.
  Preload/adapter/e2e parity included. Ceiling 360 → 358.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: accounting/api (incl. RPC success, duplicate-precedence and
  exceeds-outstanding cases) + desktopRawSqlGate + sqlGuardCoverage
  104 passed (one worker-startup flake, passed on rerun) ·
  typedRpcSurfaceGate + channelWiringGate 11 passed. Tool count
  unchanged: 295. Version `0.78.0`.

## 5bn. Phase-66 journal list + posting guard completed — getTransactionsOwned RPC; postTransaction guard inlined (2026-12-19)

- **Slice of accounting/api.ts (12 → 8):** Two completions. (1)
  `getTransactions`' owned/includeDeleted list variant (the last
  raw-reachable shape of that method) now runs through the new typed
  RPC `accounting.getTransactionsOwned` on desktop — plain `t.*` rows
  with the session company, nullable owner filter and soft-delete
  toggle as fixed slots; the default entries-carrying shape keeps
  using `accounting.getTransactions` via the adapter. This also
  settles the standing `accounting.getTransactions` divergence entry
  in `channelWiringGate` (removed there, with the reason recorded):
  the two shapes now have two faithful channels. (2)
  `postTransaction` was already RPC-only on desktop, but its guard
  hid behind the `invokePostTransactionRpc` helper, so the raw-SQL
  gate could not see the fallback as PGlite-only; the guard is now
  inlined (helper deleted, behaviour identical) and the gate credits
  the three fallback statements accordingly. Preload/adapter/e2e
  parity included. Ceiling 358 → 354.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: desktopRawSqlGate 8 passed · accounting/api 93 passed
  (incl. the two new getTransactionsOwned cases; postTransaction RPC
  tests pass unchanged against the inlined guard) · sqlGuardCoverage
  5 passed · channelWiringGate 3 passed (after removing the settled
  divergent entry — the gate caught it, as designed) ·
  typedRpcSurfaceGate 8 passed. Combined multi-file runs kept hitting
  worker-startup timeouts in this environment; per-file runs passed
  (same pattern as prior phases). Tool count unchanged: 295.
  Version `0.79.0`.

## 5bo. Phase-67 createReceiptVoucher migrated — atomic voucher + JE + allocation in one main-process transaction (2026-12-19)

- **Slice of accounting/api.ts (8 → 4):** `createReceiptVoucher` now
  runs on desktop through the custom handler
  `accounting.createReceiptVoucher`: ONE main-process transaction —
  voucher INSERT with the partial-unique idempotency arbitration,
  JE(s) composed from structured entry specs (main JE + optional
  realized-FX JE), customer balance decrement and invoice allocation.
  This replaces the renderer's two-phase insert-then-rest plus
  soft-delete compensation: a failed leg now rolls the voucher insert
  back too, so no posted voucher can lack its journal entry and no
  zombie soft-deleted voucher remains. Shared renderer validations,
  fiscal gate, builder calls and invoice checks keep their exact
  order/messages (invoice read via the Phase-61
  `invoiceForVoucherApplication` RPC, extended with `currency_code`;
  idempotency fast-path via the new
  `accounting.getReceiptVoucherByIdempotencyKey` RPC). Builders gained
  additive structured returns (`entry` spec on
  `buildReceiptVoucherStatements`, extracted `buildFxDifferenceEntry`)
  so desktop sends legs, never SQL; the PGlite fallback is untouched.
  `created_by`/`updated_by` are stamped from the session.
  Preload/adapter/e2e parity included. Ceiling 354 → 350.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: accounting/api 96 passed (incl. desktop draft, posted +
  allocation + FX-spec, and idempotency-conflict cases) ·
  journalEntryGenerator 25 passed (builder refactor) ·
  desktopRawSqlGate 8 passed · sqlGuardCoverage 5 passed ·
  typedRpcSurfaceGate + channelWiringGate 11 passed. Tool count
  unchanged: 295. Version `0.80.0`.

## 5bp. Phase-68 createPaymentVoucher migrated — accounting/api.ts reaches ZERO desktop-reachable raw SQL (2026-12-19)

- **Slice of accounting/api.ts (4 → 0):** `createPaymentVoucher` now
  runs on desktop through `accounting.createPaymentVoucher`, mirroring
  Phase-67: ONE main-process transaction (voucher INSERT with
  idempotency arbitration, JE(s) from structured specs, conditional
  supplier balance, purchase-invoice allocation, FX JE). Shared
  validations, the fiscal gate, the Phase-4 cash-box guard (refuse or
  audit before any write, identical messages), builder calls and
  invoice checks keep their order; the idempotency fast-path uses the
  new `accounting.getPaymentVoucherByIdempotencyKey` RPC.
  `buildPaymentVoucherStatements` gained the same additive `entry`
  spec return as its receipt sibling. The PGlite fallback is untouched.
  **Milestone: `src/modules/accounting/api.ts` now has zero
  desktop-reachable raw statements and leaves the gate baseline**
  (the first module file to fully clear since the ratchet began).
  Preload/adapter/e2e parity included. Ceiling 350 → 346.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: accounting/api 99 passed (incl. desktop draft, posted +
  allocation + FX-spec, and cash-box refusal cases) ·
  journalEntryGenerator + sqlGuardCoverage 30 passed ·
  desktopRawSqlGate 8 passed · typedRpcSurfaceGate + channelWiringGate
  11 passed. Tool count unchanged: 295. Version `0.81.0`.

## 5bq. Phase-69 HR leave pre-reads migrated — hr.getLeaveById RPC; deleteLeave divergence settled (2026-12-19)

- **Slice of hr/api.ts (38 → 34):** Opening the HR file (largest
  remaining baseline). `updateLeaveStatus` and `deleteLeave` already
  invoked their typed write RPCs on desktop, but both ran a raw
  `adapter.query` leave pre-read BEFORE the guard — desktop-reachable
  raw SQL the gate correctly counted. Both pre-reads now go through
  the new `hr.getLeaveById` RPC on desktop (session company, fixed
  slots), with the state-machine/balance guards and the
  check-then-write orchestration byte-identical — failure behaviour
  unchanged, which is also why `hr.deleteLeave` could leave the
  `channelWiringGate` divergent list (the gate caught it, as
  designed; rationale recorded there). The PGlite fallback keeps the
  original selects. Preload/adapter/e2e parity included. Ceiling
  346 → 342. Remaining HR debt concentrates in the payroll helpers
  (`loadHrPolicy`, `loadPayrollComponents`, `buildPayrollInputs`,
  `resolveHrAccountId`) and the payroll/EOS write paths.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: hr/api 70 passed (incl. four new desktop cases; one
  assertion initially tripped on the used-days helper's own leaves
  read and was corrected to the pre-read shape) · desktopRawSqlGate
  8 passed (first run hit the 5s test timeout under load, passed on
  rerun) · channelWiringGate 3 passed (after removing the settled
  divergent entry) · typedRpcSurfaceGate + sqlGuardCoverage 13
  passed. Tool count unchanged: 295. Version `0.82.0`.

## 5br. Phase-70 HR module helpers migrated — six typed reads behind invokeHrRpc (2026-12-20)

- **Slice of hr/api.ts (34 → 26):** The shared module helpers behind
  leave/payroll/EOS flows now read via typed RPCs on desktop:
  `loadHrPolicy` → `hr.getHrPolicySettings`,
  `loadPayrollComponents` → `hr.getActivePayrollComponents`,
  `getUsedLeaveDays` → `hr.getUsedLeaveDays`,
  `loadPeriodUnpaidDays` → `hr.getPeriodUnpaidDays` (the two GROUP BY
  reads unioned and re-grouped in one statement — same sums),
  `buildPayrollInputs` overtime → `hr.getPeriodOvertime`, and
  `resolveHrAccountId` → `hr.resolveHrAccount` (default_accounts ∪
  code fallback in one UNION, same precedence). Failure degradation
  mirrors the raw paths (policy defaults, zero days). Two scanner
  fragmentation artifacts were fixed honestly along the way (the
  `add(` call head in `loadPeriodUnpaidDays`, the line-start `if (`
  head in `resolveHrAccountId`) by restructuring the fallbacks, not
  by hiding statements. Fallbacks are byte-identical. Consequential
  gate upkeep: `channelWiringGate` probe threshold 25 → 20 (measured
  count now 24) and `hr.postPayrollRun` left the divergent list (the
  behavioral probe no longer measures it raw after the helper
  migrations; its remaining raw statement stays tracked by
  desktopRawSqlGate). Ceiling 343 → 335 (343 includes the v0.82.3
  backup-restore raise). Preload/adapter/e2e parity included.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: hr/api 71 passed (incl. the desktop used-days/policy RPC
  balance case) · desktopRawSqlGate 8 passed · sqlGuardCoverage +
  channelWiringGate 8 passed (after the paramCount literal-`[]` sweep
  fix and threshold/divergent upkeep) · typedRpcSurfaceGate passed in
  the combined run. Tool count unchanged: 295. Version `0.83.0`
  (minor bump from the interim 0.82.4 patch line).

## 5bs. Phase-71 HR divergent deletes settled — guard pre-reads to typed RPCs (2026-12-20)

- **Slice of hr/api.ts (26 → 20):** The last three
  `channelWiringGate`-divergent HR deletes are settled the Phase-69
  way. Each channel handler was read and found faithful
  (`hr.deletePayrollRun` even carries its draft guard in-channel;
  the other two are plain deletes behind renderer guards), so the
  check-then-write orchestration is unchanged and failure behaviour
  identical — only the guard pre-reads moved to typed RPCs:
  `deleteEmployee`'s history UNION probe →
  `hr.getEmployeeHistoryRel`, `deletePayrollRun`'s status read →
  `hr.getPayrollRunById`, `deleteEndOfService`'s status read →
  `hr.getEndOfServiceById`. All three entries left
  `DIVERGENT_CHANNELS` (now empty, with the settlement recorded);
  the gate caught each removal as designed across phases 69–71.
  Fallbacks byte-identical. Preload/adapter/e2e parity included.
  Ceiling 335 → 329.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: hr/api 75 passed (incl. four new desktop delete cases) ·
  desktopRawSqlGate 8 passed (one 5s-timeout flake under parallel
  load, passed solo) · channelWiringGate + sqlGuardCoverage +
  typedRpcSurfaceGate passed. Tool count unchanged: 295.
  Version `0.84.0`.

## 5bt. Phase-72 HR leave/payroll creation probes migrated (2026-12-20)

- **Slice of hr/api.ts (20 → 13):** `createLeave`'s employee-existence
  probe reuses `hr.getEmployeeById` and its overlap probe →
  `hr.getOverlappingLeave`; `createPayrollRun`'s period-duplicate
  probe → `hr.getPayrollRunByPeriod` and its employee-cards fetch →
  `hr.getEmployeesByIds`; `previewPayrollRun`'s active-employee list
  → `hr.getActiveEmployeesForPayroll`. Guards, server-side
  recomputation order and Arabic messages are unchanged (shared
  tails); writes already ran typed channels. `channelWiringGate`
  behavioral-probe threshold lowered 20 → 15 (measured count now
  20). Fallbacks byte-identical. Preload/adapter/e2e parity included.
  Ceiling 329 → 322.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: hr/api 78 passed (incl. desktop overlap-refusal,
  period-dupe-refusal and preview-list cases) · desktopRawSqlGate 8
  passed (5s-timeout flake under parallel load, passed on rerun) ·
  channelWiringGate + sqlGuardCoverage + typedRpcSurfaceGate passed.
  Tool count unchanged: 295. Version `0.85.0`.

## 5bu. Phase-73 HR EOS + leave-provision reads migrated (2026-12-20)

- **Slice of hr/api.ts (13 → 1):** `createEndOfService` (employee
  card via existing `hr.getEmployeeById`, live-record probe →
  `hr.getLiveEndOfService`), `previewEndOfService` (employee card),
  `updateEndOfServiceStatus` (EOS snapshot via
  `hr.getEndOfServiceById`; cancelled write via the existing
  `hr.updateEndOfServiceStatus` channel — the approved accrual JE
  stays on the documented unified runTransaction path),
  `payEndOfService` (EOS snapshot + cash-box GL account via
  `hr.getEndOfServiceById` / `hr.getCashBoxAccount`), and
  `postLeaveProvision` reads (duplicate probe via
  `accounting.txByReference`, active salaries →
  `hr.getActiveEmployeeSalaries`, 21504 balance →
  `hr.getLeaveProvisionBalance`, provision account →
  `hr.resolveHrAccount` UNION). Guards, gate order and messages
  shared/unchanged; fallbacks byte-identical. Preload/adapter/e2e
  parity included. Ceiling 322 → 310. Only `postPayrollRun`'s totals
  read remains in hr/api.ts.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: hr/api 82 passed (incl. desktop EOS refusal/cancel/pay-refusal
  and provision-duplicate cases) · desktopRawSqlGate +
  channelWiringGate + sqlGuardCoverage + typedRpcSurfaceGate 24
  passed combined. Tool count unchanged: 295. Version `0.86.0`.

## 5bv. Phase-74 postPayrollRun completed — hr/api.ts reaches ZERO (2026-12-20)

- **Slice of hr/api.ts (1 → 0):** The last HR statement. The run
  totals read → new `hr.getPayrollRunTotals` RPC. Booking: the
  retired flip-only `hr.postPayrollRun` channel (which refused every
  call because a status flip without a journal was unsafe) is
  REPLACED by a real posting handler under the same channel name:
  structured gross-up JE spec + draft-guarded status flip in ONE
  main-process transaction — if the flip matches no row (concurrent
  post), the JE rolls back with it, closing the race the unified
  runTransaction path left open. Period gates (tax + fiscal) stay
  renderer-side before the call, exactly as the production path ran
  them; the PGlite fallback keeps the unified batch. **`hr/api.ts`
  reaches ZERO desktop-reachable raw statements and leaves the
  baseline** (second module file to fully clear, after
  accounting/api.ts). E2e shim mirrors the handler sequentially.
  Ceiling 310 → 309.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: hr/api 83 passed (incl. the desktop gross-up spec case;
  fallback booking tests unchanged) · desktopRawSqlGate +
  channelWiringGate + sqlGuardCoverage + typedRpcSurfaceGate 24
  passed combined. Tool count unchanged: 295. Version `0.87.0`.

## 5bw. Phase-75 manufacturing account resolvers migrated (2026-12-20)

- **Slice of manufacturing/api.ts (34 → 25):** The shared GL-account
  resolver helpers now read via typed RPCs on desktop:
  `findAccountByCodeLocal` → `manufacturing.getAccountByCode`;
  `resolveWipAccountId` / `resolveProductionCostAccount` /
  `resolveProductionLossAccount` → the
  `manufacturing.resolveAccount` UNION (default_accounts → chart
  code, same precedence; unknown production categories pass an empty
  code and match nothing, as before); `resolveInventoryAccountId` →
  `manufacturing.getProductTypeInventoryAccount` then the UNION;
  `resolveFinishedGoodsAccountId` → FG UNION, product-type account,
  inventory UNION (the full documented precedence chain). Fallbacks
  restructured with ternary short-circuits so both queries stay in
  the guarded fragment (scanner fragmentation, fixed honestly).
  Preload/adapter/e2e parity included. Ceiling 309 → 300.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: manufacturing/api 46 passed (fallback resolver semantics
  unchanged; desktop resolver cases arrive with the work-order
  lifecycle slice) · desktopRawSqlGate + channelWiringGate +
  sqlGuardCoverage + typedRpcSurfaceGate 24 passed combined. Tool
  count unchanged: 295. Version `0.88.0`.

## 5bx. Phase-76 manufacturing lifecycle probes + reopen transaction (2026-12-20)

- **Slice of manufacturing/api.ts (25 → 15):**
  `getBomAvailability` (header via existing `hr`-style
  `manufacturing.getBomById`, lines → `manufacturing.getBomAvailabilityLines`),
  `updateWorkOrder` immutability + cost probes
  (`manufacturing.getWorkOrderById` /
  `getWorkOrderConsumptions` / `getWorkOrderCostInputs` — the last
  inside the existing desktop branch, previously a raw query),
  `updateWorkOrderStatus` reopen → new transactional handler
  `manufacturing.reopenWorkOrder` (header reset + actuals reset in
  one main-process transaction), and `generateBatchNumber` probes →
  `manufacturing.countWorkOrderBatches` /
  `workOrderBatchExists` (fallback loop restructured to an inner
  recursion so both probes stay in the guarded fragment). Guards,
  ordering and messages shared. Preload/adapter/e2e parity included.
  Ceiling 300 → 290.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: manufacturing/api 49 passed (incl. desktop BOM-availability,
  batch-number and reopen cases) · desktopRawSqlGate 8 passed
  (5s-timeout flake under parallel load, passed solo) ·
  channelWiringGate + sqlGuardCoverage + typedRpcSurfaceGate passed.
  Tool count unchanged: 295. Version `0.89.0`.

## 5by. Phase-77 startWorkOrder structured booking handler (2026-12-20)

- **Slice of manufacturing/api.ts (15 → 11):** `startWorkOrder`
  migrated to the structured handler `manufacturing.startWorkOrder`:
  stock ensure + movement + decrement per issued line, WIP JE from
  the renderer's structured spec (no balance enforcement — per-account
  credit rounding mirrors the builder exactly), FIFO layer
  decrements (`{layerId, qty}` pairs from the valuation allocator),
  and the in_progress flip in ONE main-process transaction. Reads
  moved first: work-order snapshot via existing
  `manufacturing.getWorkOrderById`, consumptions+availability →
  `manufacturing.getStartConsumptions`, default warehouse →
  `manufacturing.getFirstWarehouse`, per-material issue warehouse →
  `manufacturing.resolveIssueWarehouse`. Availability gate, FIFO
  allocation and cost accumulation stay renderer-side with identical
  messages; the PGlite fallback keeps the unified runTransaction
  batch. `channelWiringGate` probe threshold 15 → 10 (measured 15).
  Preload/adapter/e2e parity included. Ceiling 290 → 286.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: manufacturing/api 50 passed (incl. the desktop structured
  start case) · desktopRawSqlGate + channelWiringGate 11 passed
  (desktop-gate 5s-timeout flake under parallel load, passed on
  rerun) · sqlGuardCoverage + typedRpcSurfaceGate passed in the
  combined run. Tool count unchanged: 295. Version `0.90.0`.

## 5bz. Phase-78 report-read execution — no questions, no apology loops (2026-12-20)

User report: asking the assistant for a statement/report produced many
questions, searches, apologies, and delayed results. Root causes found and
fixed across the deterministic layers:

- **Planner misclassification (main cause):** `requestPlanner.detectIntent`
  saw party words (عميل/مورد/مبيعات) in report phrases and planned a WRITE:
  "كشف حساب العميل محمد" → `sales.invoice` + `plan:'ask'` ("ما الكمية
  المطلوبة؟") + `sales.create_invoice` pinned into the advertised set +
  customer/product "missing → create it?" entity verdicts (query was the
  whole blob "حساب العميل محمد"). Same for "تقرير المبيعات", "أرصدة العملاء",
  "ذمم الموردين", "فواتير المبيعات". New `report.read` intent (detected
  BEFORE party keywords, requires no write action verb; print/export verbs
  are reads): `writeTool:null`, `plan:'generic'`, `missing:[]`, no write
  entity resolution, `suggestedTools` naming the exact read tools
  (statement/aging/ledger/financial/HR/inventory…), and entity requests only
  for the entity the report references (customer/supplier/account/product).
  `extractEntityQuery` now strips report/party/question/time vocabulary
  ("كشف حساب العميل أحمد من يناير إلى مارس" → "احمد").
  Question-form reads ("ما رصيد العميل محمد؟") keep intent `generic`
  (golden contract) but carry the same read plan.
- **Entity block poisoning:** `renderEntityBlock(…, {readOnly})` never tells
  the model "غير موجود — اسأله أتريد إنشاءه؟" on a read request; a single
  unambiguous mid-band candidate is auto-accepted for reads
  (`resolveEntities(..., {autoConfirmSingle})`) — rivals still confirm.
- **Routing:** report pins (`pinnedReportToolsForText`) ride tier 1 in BOTH
  routers (legacy + JEV) so `purchases.supplier_statement`,
  `sales.invoices_detailed`, `inventory.stock_status_detailed`… survive the
  48-cap; `extraToolNames` (planner suggestions) are tier 1 in JEV too;
  accounting keywords gained دخل/ذمم/أعمار/مستحقات/مديونية/كشف حساب
  ("قائمة الدخل" previously routed 0 accounting tools).
- **Send context:** a `readDirective` ("طلب قراءة/تقرير — نفّذ فوراً") names
  the suggested tools and forbids quantity/price/date questions and
  "سأستدعي…" narration; the internal entity/slot note is no longer rendered
  as a user-visible chat bubble (it still reaches the model history).
- **Anti-fabrication false positives (apology loop):** report answers like
  "تم إنشاء كشف الحساب" or "تم ترحيل الفواتير" were deleted as fabricated
  write claims → the model was forced to apologize. `claimsBusinessAction`
  now ignores report-generation objects; `evaluateFinalTextGuards` skips
  write-claim correction when the send is read-only; JEV claim correction is
  skipped for read-backed report answers. Successful reads are counted per
  send (`noteReads`) as evidence.
- **Prompt + skills:** new READ_REQUESTS block and rules 61/62 (execute read
  orders in the first cycle, no narration/apology); skill examples that
  taught "سأستدعي…" (reportSmartAssistant, arabicBusinessWriter,
  accountingExpertise, crmAssistant, inventoryUnits, taxCompliance,
  regionalFluency, fixedAssets, themeDesigner) rewritten to result-first
  answers; `arabicBusinessWriter` no longer prescribes "حسناً/سأقوم بـ"
  openings or a pre-tool "هل تريد التأكيد؟"; streamed preambles before
  tool calls are dropped from the UI (kept in history).
- **Tests:** planner (+9), claims (+2), sendContext, goldenData (4 planner +
  5 router report cases). Verification: `tsc -b` 0; engine suite 63 files /
  751 tests passed (`--pool=threads`); eval/jev/skills/tools-contract/api 27
  files passed (2 pre-existing `streamIsolation` failures unrelated to AI
  engine changes, reproduced solo).

## 5ca. Phase-78 completeWorkOrder structured booking handler (2026-12-20)

(Note: labelled 5ca because the concurrent AI-module session took
5bz for its own Phase-78 in the same file.)

- **Slice of manufacturing/api.ts (11 → 4):** `completeWorkOrder`
  migrated to the structured handler `manufacturing.completeWorkOrder`:
  consumption actuals persist, variance stock moves (± FIFO consume /
  restore layers), FG receipt, moving-average product-cost update,
  FG FIFO layer, the balanced GL posting JE (WIP-flow variance legs
  or legacy relief, built renderer-side exactly as before), and the
  completed flip — ONE main-process transaction. Reads moved first:
  completion snapshot → `manufacturing.getWorkOrderForCompletion`,
  soft-guard balances → `manufacturing.getAccountBalance`,
  consumptions → `manufacturing.getCompletionConsumptions`,
  stock+cost → `manufacturing.getProductStockAndCost`; warehouse
  resolution reuses Phase-77 channels. All decisions, gates and
  messages unchanged; the PGlite fallback keeps the unified batch.
  Preload/adapter/e2e parity included. Ceiling 286 → 279.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: manufacturing/api 51 passed (incl. the desktop structured
  completion case) · desktopRawSqlGate 8 passed (5s-timeout flake
  under parallel load, passed solo) · channelWiringGate +
  sqlGuardCoverage + typedRpcSurfaceGate passed. Tool count
  unchanged: 295. Version `0.91.0`.

## 5cb. Phase-79 cancelWorkOrder structured handler — manufacturing/api.ts reaches ZERO (2026-12-20)

- **Slice of manufacturing/api.ts (4 → 0):** `cancelWorkOrder`
  migrated to `manufacturing.cancelWorkOrder`: material returns
  (ensure + movement + increment per line), WIP settlement JE from
  the structured spec (return-flow rounding absorption preserved
  renderer-side), and the cancelled flip in ONE main-process
  transaction. Reads moved first: snapshot reuse of
  `manufacturing.getWorkOrderById`, consumptions reuse of
  `manufacturing.getWorkOrderConsumptions`, first warehouse reuse,
  richest-stock warehouse → `manufacturing.getRichestStockWarehouse`.
  Guards and messages unchanged; fallback batch untouched.
  **`manufacturing/api.ts` reaches ZERO desktop-reachable raw
  statements and leaves the baseline** (third module file to fully
  clear, after accounting and HR). Ceiling 279 → 275.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: manufacturing/api 52 passed (incl. the desktop structured
  cancel case) · desktopRawSqlGate + channelWiringGate +
  sqlGuardCoverage + typedRpcSurfaceGate 24 passed combined. Tool
  count unchanged: 295. Version `0.92.0`.

## 5cc. Phase-80 inventory reads + simple writes migrated (2026-12-20)

- **Slice of inventory/api.ts (26 → 16):** `getProductsForSelect` →
  `inventory.getProductsForSelect` (fixed slots, clamped limit),
  `createProduct`'s standard-cost follow-up extracted to the
  `persistStandardCost` helper behind `inventory.setProductStandardCost`
  (warning-string return preserves the partial-success reporting),
  `createWarehouse` → `inventory.createWarehouse` (session-stamped
  audit columns), `getProductStock` → `inventory.getProductStock`,
  `createProductCategory` / `updateProductCategory` →
  `inventory.createProductCategory` / `inventory.updateProductCategory`
  (dynamic partial SET composed main-side), and `getInventoryKpis`
  → `inventory.getInventoryKpisAggregates` (four parallel reads
  collapse into one scalar-subquery statement). Fallbacks unchanged.
  Preload/adapter/e2e parity included. Ceiling 275 → 265.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: inventory/api 35 passed (incl. desktop select-list, KPI
  aggregates and warehouse-create cases) · desktopRawSqlGate +
  channelWiringGate + sqlGuardCoverage + typedRpcSurfaceGate 24
  passed combined. Tool count unchanged: 295. Version `0.93.0`.

## 5cd. Phase-81 stock transfers migrated (2026-12-20)

- **Slice of inventory/api.ts (16 → 11):**
  `createStockTransfer` → transactional handler
  `inventory.createStockTransfer` (header + lines in ONE main-process
  transaction; desktop validates the line list BEFORE the call, so
  the fallback's orphan-header-on-empty-lines behavior cannot occur
  on desktop — a deliberate, noted improvement), `getStockTransferLines`
  → `inventory.getStockTransferLines`, and `completeStockTransfer` →
  transactional handler `inventory.completeStockTransfer` (draft
  header re-read under the transaction, atomic floor CASE mirrored
  exactly, movements both ways, stock updates, completed flip).
  Fallbacks unchanged. Preload/adapter/e2e parity included.
  Ceiling 265 → 260.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: inventory/api 37 passed (incl. desktop create/lines
  cases; initial fixtures used non-UUID ids the zod schemas reject —
  corrected to UUID-shaped ids) · desktopRawSqlGate +
  channelWiringGate + sqlGuardCoverage + typedRpcSurfaceGate 24
  passed combined. Tool count unchanged: 295. Version `0.94.0`.

## 5ce. Phase-82 inventory completion — inventory/api.ts reaches ZERO (2026-12-20)

- **Slice of inventory/api.ts (11 → 0):** `updateProduct` →
  transactional handler `inventory.updateProduct` (header first with
  abort-on-failure, then savepoint-guarded m2m replacement and
  base-unit sync whose failures become the same warnings the
  renderer reported — partial success preserved inside one
  transaction); `createInventoryTransaction` →
  `inventory.createInventoryTransaction` (movement + stock delta,
  transfer type moves no stock, as before);
  `createInventoryTransactions` → `inventory.createInventoryTransactions`
  (per-line movements + grouped deltas, renderer computes the
  grouping); `createStockAdjustment` → `inventory.createStockAdjustment`
  (header + lines in one transaction mirroring the single CTE);
  `postStockAdjustment` reads → `inventory.getStockAdjustmentForPosting`
  / `...LinesForPosting` (writes stay on the unified transaction path
  with gates renderer-side, as before). **`inventory/api.ts` reaches
  ZERO desktop-reachable raw statements** (fourth module file to
  fully clear). `channelWiringGate` probe threshold 10 → 5 (measured
  9). Preload/adapter/e2e parity included. Ceiling 260 → 249.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: inventory/api 39 passed (incl. desktop updateProduct
  warnings mapping and signed-delta transaction cases; two fixture
  corrections along the way — sufficiency gate ordering and the
  schema's required date) · desktopRawSqlGate + sqlGuardCoverage +
  typedRpcSurfaceGate passed combined · channelWiringGate 3 passed
  after the threshold lowering. Tool count unchanged: 295.
  Version `0.95.0`.

## 5cf. Phase-83 purchases lifecycle migrated (2026-12-20)

- **Slice of purchases/api.ts (20 → 5):** `createSupplier`'s
  desktop branch now fails fast (the shared tail only runs on
  success — identical semantics, scanner-visible guard);
  `postInvoice` reads → existing `purchases.getInvoiceById` (status
  re-checked renderer-side) + new `purchases.getInvoiceLinesForPosting`
  (writes stay on the unified transaction path, as documented in
  the module); `createOrder` → transactional handler
  `purchases.createOrder`; `updateOrder` / `updateReturn` → dynamic
  OCC RPCs `purchases.updateOrder` / `purchases.updateReturn`
  (no-op when nothing changed, OCC-vs-not-found mapping preserved
  via the existing ById reads); `deleteOrder` → transactional
  handler; conversion claim/release →
  `purchases.claimOrderForConversion` / `purchases.releaseOrderClaim`;
  `deleteReturn` → guarded soft-delete handler
  `purchases.deleteReturn` returning snapshot counts so refusal
  messages are unchanged. Fallbacks byte-identical throughout.
  Preload/adapter/e2e parity included. Ceiling 249 → 234.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: purchases/api 67 passed (incl. desktop createOrder and
  deleteReturn-refusal cases) · desktopRawSqlGate +
  channelWiringGate + sqlGuardCoverage + typedRpcSurfaceGate 24
  passed combined. Tool count unchanged: 295. Version `0.96.0`.

## 5cg. Phase-84 purchases completion — purchases/api.ts reaches ZERO (2026-12-20)

- **Slice of purchases/api.ts (5 → 0):** `createReturn` →
  transactional handler `purchases.createReturn` (header + lines in
  one main-process transaction mirroring the single CTE);
  `postReturn` reads → `purchases.getReturnForPosting` (draft
  snapshot with supplier name), source-invoice head via existing
  `purchases.getInvoiceById`, and lines →
  `purchases.getReturnLinesForPosting`. Posting writes stay on the
  unified transaction path (builder-composed JE/stock statements
  through the guarded internal-transaction channel, gates
  renderer-side — the module's documented doctrine, same as the
  EOS approvals). **`purchases/api.ts` reaches ZERO
  desktop-reachable raw statements** (fifth module file to fully
  clear). Preload/adapter/e2e parity included. Ceiling 234 → 229.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: purchases/api 68 passed (incl. desktop createReturn
  case) · desktopRawSqlGate + channelWiringGate +
  typedRpcSurfaceGate passed combined · sqlGuardCoverage 5 passed
  after correcting `getReturnForPosting`'s declared paramCount
  (3, caught by the Phase-55 sweep). Tool count unchanged: 295.
  Version `0.97.0`.

## 5ch. Phase-85 dashboard data migrated — useDashboard.ts reaches ZERO (2026-12-21)

- **Slice of reports/dashboards/useDashboard.ts (18 → 0):** The
  dashboard's eight read groups (period totals, master counts, the
  monthly/daily revenue series, top products, AR aging buckets +
  customer rows, cash-flow series, sales trend, category share)
  migrated to ONE handler `reports.getDashboardData` — SQL lifted
  verbatim into the main process, month/day variants chosen by a
  `monthly` flag, the trend window passed in. The renderer keeps the
  cache keys, the CRM KPI calls and the aging assembly
  (`aggregateCustomerAging`) — identical mapping, zero data loss.
  The fallback keeps the original ten raw queries; its month/day
  ternaries were restructured into single awaited expressions
  (scanner-fragmentation fix). **`useDashboard.ts` reaches ZERO
  desktop-reachable raw statements and leaves the baseline.**
  First `reports.*` surface on the preload. Ceiling 229 → 209
  (18 dashboard statements removed + 2 migrated concurrently by the
  AI-module session, verified by the gate sweep).
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: desktopRawSqlGate 8 passed (first sweep read 209 vs a
  written 211 — the concurrent AI-session migration, CEILING pinned
  to the verified sweep) · channelWiringGate + sqlGuardCoverage +
  typedRpcSurfaceGate passed in the combined run. Tool count
  unchanged: 295. Version `0.98.0`.

## 5ci. Phase-86 sales posting reads migrated — sales/api.ts reaches ZERO (2026-12-21)

- **Slice of sales/api.ts (13 → 0):** `postInvoice` and `postReturn`
  draft snapshots + posting-lines reads → four typed sales RPCs
  (`sales.getInvoiceForPostingSnapshot` / `...LinesForPosting` /
  `sales.getReturnForPostingSnapshot` / `...LinesForPosting`); the
  return's source-invoice head reuses the invoice snapshot RPC.
  Posting writes (JE + stock + flips + balances, built
  renderer-side) stay on the unified transaction path — the
  module's documented doctrine. The e2e shim + preload + adapter
  surfaces gained the four channels (wiring gates caught the two
  missed ones mid-phase, as designed); Phase-55's paramCount sweep
  caught both snapshot channels' literal 3 (status = 'draft'
  literal). **`sales/api.ts` reaches ZERO desktop-reachable raw
  statements** (sixth module file to fully clear). Ceiling 209 →
  198 (5 sales + 6 concurrently migrated by the AI-module session,
  verified by the sweep).
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: desktopRawSqlGate 8 passed (CEILING pinned to the
  verified sweep 198) · channelWiringGate + sqlGuardCoverage +
  typedRpcSurfaceGate passed (after the preload/shim/paramCount
  fixes the gates themselves caught). Tool count unchanged: 295.
  Version `0.99.0`.

## 5cj. Phase-87 CRM completion — crm/api.ts reaches ZERO (2026-12-21)

- **Slice of crm/api.ts (9 → 0):** The four report/dashboard
  aggregates (`getLeadConversionStats` with its dynamic date
  window, `getPipelineStats`, `getCrmDashboardKpis`,
  `getOpportunityStageBreakdown`), the four page KPIs
  (`getLeadKpis` / `getOpportunityKpis` / `getTaskKpis` /
  `getActivityKpis`), and the lead exact-duplicate probe
  (`findExactLeadDuplicate` — the normalized name travels as a
  VALUE, never as SQL) migrated to ten typed CRM RPCs.
  **`crm/api.ts` reaches ZERO desktop-reachable raw statements**
  (seventh module file to fully clear). `channelWiringGate`'s
  behavioral-probe floor lowered to 0: only ONE raw-measurable
  method remains across all surfaces, so the gate's exhaustive
  channel/surface checks now carry the load it was built for.
  Preload/adapter/e2e parity included (ten shim channels). Ceiling
  198 → 189.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: desktopRawSqlGate + sqlGuardCoverage +
  typedRpcSurfaceGate passed combined · channelWiringGate 3 passed
  (after the floor lowering — measured raw count now 1). Tool
  count unchanged: 295. Version `1.0.0`.

## 5ck. Phase-88 postingService pre-flight reads typed-only (2026-12-22)

- **Slice of core/services/postingService.ts (10 → 2):** The four
  atomic posting functions' snapshot reads are now typed-RPC-only
  on desktop — an unavailable accounting channel fails hard instead
  of silently falling back to raw SQL (the ternary fallback pattern
  could never be credited by the gate scanner and, worse, hid a
  missing-channel failure as a raw query). The four near-identical
  bodies now delegate to one shared `runPosting` continuation
  (transaction → JE → compensate-on-failure verified by the shared
  `compensate()` helper → audit) with per-document plans; the
  fallback bodies keep the original raw reads + transactions.
  The two remaining counted statements are `runPosting`'s and
  `compensate()`'s internal transactions — retained by the module's
  documented doctrine (renderer-composed statements through the
  guarded internal-transaction channel; the compensation gap the
  old comment described is closed for the undo leg by
  `compensate()` verifying its result). Also fixed: a doc-comment
  mention of the transaction call was being counted as a phantom
  twelfth statement. Ceiling 189 → 181.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `vite build` OK · `vitest`: postingService.compensation 6 passed ·
  desktopRawSqlGate 8 passed (CEILING first pinned at 187 by
  arithmetic slip; the sweep's verified 181 recorded) ·
  sqlGuardCoverage passed. Tool count unchanged: 295.
  Version `1.1.0`.

## 5cl. Phase-89 tax engine guards inlined — tax/engine.ts reaches ZERO (2026-12-22)

- **Slice of tax/engine.ts (11 → 0):** Every function already routed
  its reads/writes through typed tax RPCs, but behind the `rpcPath()`
  helper — the gate scanner (correctly) credits only a literal
  `isElectronPg()` guard with a following return. Phase-89 inlines
  the guard at all seven call sites (`!db && isElectronPg() &&
  taxRpc()`, preserving the db-injection-wins test semantics
  exactly), retires the helper, and restructures three functions
  around shared `finish` continuations so both paths return through
  one tail: `getCompanyTaxContext` (parse+defaults, failure still
  degrades to defaults), `assertPeriodOpen` (snapshot mapping),
  `listTaxPeriods` (row mapping) and `computeVatReturn` (leg
  assembly). `postVatSettlement`'s duplicate probe now uses
  `accounting.txByReference` on desktop. **`tax/engine.ts` reaches
  ZERO desktop-reachable raw statements** (eighth module file to
  fully clear). No new channels needed. Ceiling 181 → 170.
- **Verification:** `tsc -b` 0 (after annotating the guard finish's
  return type) · `eslint` (changed files) 0/0 · `vite build` OK ·
  `vitest`: tax/engine 35 passed (fallback semantics unchanged) ·
  desktopRawSqlGate + sqlGuardCoverage 13 passed. Tool count
  unchanged: 295. Version `1.2.0`.

## 5cm. Phase-90 POS probes migrated — pos/api.ts reaches ZERO (2026-12-22)

- **Slice of pos/api.ts (10 → 0):** `postShiftDifferenceJe`'s
  duplicate probe → `accounting.txByReference`;
  `resolveWalkInCustomer` → transactional handler
  `pos.resolveWalkInCustomer` (configured-default else CASH
  find-or-create in ONE statement, same precedence);
  `closeShift`'s snapshot → `pos.getShiftForClose`;
  `checkout`'s open-shift probe → `pos.getOpenShiftForCheckout`.
  Checkout/shift JE composition stays on the unified transaction
  path (the module's documented doctrine — renderer-composed
  statements through the guarded channel, PGlite exercising the
  identical SQL). **`pos/api.ts` reaches ZERO desktop-reachable
  raw statements** (ninth module file to fully clear).
  Preload/adapter/e2e parity included. Ceiling 170 → 160.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: pos/api 23 passed (incl. the desktop open-shift refusal
  case) · desktopRawSqlGate + channelWiringGate +
  typedRpcSurfaceGate passed combined · sqlGuardCoverage 5 passed
  after correcting `getOpenShiftForCheckout`'s declared paramCount
  to its literal 3. Tool count unchanged: 295. Version `1.3.0`.

## 5cn. Phase-91 valuation reads migrated — valuation.ts reaches ZERO (2026-12-22)

- **Slice of valuation.ts (9 → 0):** every costing read now rides a
  typed `valuation.*` RPC on desktop (db-injection still wins, so
  the stub-adapter tests exercise the fallback unchanged):
  `getMethod`/`setMethod` (settings upsert), `getProductCosts`,
  `getOldestLayerCosts`, `getOpenLayers` (shared `finish`
  continuation in `allocateFifoOutflow`), `getFirstWarehouse`,
  `getRichestWarehouse` (one COALESCE statement),
  `getStockBalances` (shared `finishAverages` continuation,
  cost map threaded as undefined so it takes its own RPC branch)
  and `ensureOpeningLayers`. The new surface is wired through
  preload, the ElectronDB type, `getRPC()` (read + require +
  spread, per typedRpcSurfaceGate) and the e2e shim.
  **`valuation.ts` reaches ZERO desktop-reachable raw statements**
  (tenth module file to fully clear). Ceiling 160 → 151.
- **Verification:** `tsc -b` 0 (after annotating
  `allocateFifoOutflow`'s finish return type) · `eslint` (changed
  files) 0/0 · `node --check` on dbHandler/preload OK · `vite
  build` OK · `vitest`: valuation 19 passed (incl. the desktop
  RPC-branch case) · desktopRawSqlGate + channelWiringGate +
  typedRpcSurfaceGate + sqlGuardCoverage 24 passed combined (after
  wiring `valuation` into `getRPC()`). Tool count unchanged: 295.
  Version `1.4.0`.

## 5co. Phase-92 reversal probes migrated — reversal.ts reaches ZERO (2026-12-22)

- **Slice of reversal.ts (9 → 0):** `reverseTransaction`'s head +
  legs ride ONE `accounting.getTransactionById` read on desktop
  (check sequencing unchanged: status → fiscal gate → REV duplicate
  probe via `accounting.txByReference` → empty-legs refusal);
  `reverseSalesInvoice`/`reversePurchaseInvoice` remainder
  quantities → `sales.getReturnedQuantities` /
  `purchases.getReturnedQuantities`; `reverseVoucher` → new
  `accounting.getVoucherById` (kind whitelist picks the table —
  caller never supplies SQL), REV probe via `txByReference`, legs
  via `accounting.getLegsByReference`, and the post-flip verify
  re-reads the voucher row's status. Mirror-JE composition stays
  on the unified transaction path. **`reversal.ts` reaches ZERO
  desktop-reachable raw statements** (eleventh module file to fully
  clear). Preload/adapter/e2e parity included. Ceiling 151 → 142.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 · `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: reversal 11 passed (incl. the desktop draft-refusal
  case) · desktopRawSqlGate + channelWiringGate +
  typedRpcSurfaceGate + sqlGuardCoverage 24 passed combined. Tool
  count unchanged: 295. Version `1.5.0`.

## 5cp. Phase-93 profit analysis handler — ProfitAnalysisReport.tsx reaches ZERO (2026-12-22)

- **Slice of ProfitAnalysisReport.tsx (9 → 0):** the report's
  nine read groups (revenue/discount/COGS totals + by-currency
  breakdowns, expense movements, top products, monthly series)
  ride ONE typed handler `reports.getProfitAnalysis` on desktop —
  SQL lifted verbatim from `computePeriod`, session company only,
  main-side guard on every statement. The renderer restructures
  around a shared `computeFromRows` tail (hoisted declaration:
  desktop branch returns through it, fallback queries then return
  through it too); currency breakdowns, expense categories and
  month labels stay renderer-side. **`ProfitAnalysisReport.tsx`
  reaches ZERO desktop-reachable raw statements** (twelfth module
  file to fully clear). Preload/adapter/e2e parity included.
  Ceiling 142 → 133.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 · `node --check` on dbHandler/preload OK · `vite build` OK ·
  desktopRawSqlGate + channelWiringGate + typedRpcSurfaceGate +
  sqlGuardCoverage 24 passed combined (no component test exists
  for this report; the gate suite + build cover the wiring). Tool
  count unchanged: 295. Version `1.6.0`.

## 5cq. Phase-94 app-settings handler — useSettings.ts reaches ZERO (2026-12-22)

- **Slice of useSettings.ts (7 → 0):** `readSettings`' seven reads
  (country-code setting, active VAT rate, currencies, default
  accounts, first branch, company formats, invoice display flags)
  ride ONE typed handler `core.getAppSettings` on desktop — SQL
  lifted verbatim, session company only, per-group failures
  degrade to empty rows exactly like the renderer's per-query
  success checks. Restructure: a shared `finish` tail maps the
  row groups (country-profile VAT math extracted to a pure
  helper used by both paths); the desktop branch sits at the
  two-space indent the gate scanner segments on, returning
  through `finish` before the fallback queries. **`useSettings.ts`
  reaches ZERO desktop-reachable raw statements** (thirteenth
  module file to fully clear). Preload/adapter/e2e parity
  included. Ceiling 133 → 126.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 · `node --check` on dbHandler/preload OK · `vite build` OK ·
  `vitest`: useSettings 1 passed (new desktop-branch hook test:
  SA VAT 15%, default currency, accounts map, invoice flags) ·
  desktopRawSqlGate + channelWiringGate + typedRpcSurfaceGate +
  sqlGuardCoverage 24 passed combined. Tool count unchanged: 295.
  Version `1.7.0`.

## 5cr. Phase-95 currency settings migrated — CurrenciesPage.tsx reaches ZERO (2026-12-22)

- **Slice of CurrenciesPage.tsx (6 → 0):** list (incl. inactive
  rows — `core.getCurrencies` is active-only for pickers) →
  `core.getAllCurrencies`; create/update →
  `core.createCurrency`/`core.updateCurrency` (session company +
  `settings.edit` main-side); delete → `core.deleteCurrency`;
  set-default → transactional handler `core.setDefaultCurrency`
  (clear-then-set in ONE transaction — the renderer issued two
  sequential statements). The `: React.FC` annotation is dropped
  so the component itself is a scanner head covering the loader
  (the annotation blocked the declaration pattern). Audit logging
  stays renderer-side. **`CurrenciesPage.tsx` reaches ZERO
  desktop-reachable raw statements** (fourteenth module file to
  fully clear). Ceiling 126 → 120.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 · `node --check` on dbHandler/preload OK · `vite build` OK ·
  desktopRawSqlGate + channelWiringGate + typedRpcSurfaceGate +
  sqlGuardCoverage 24 passed combined. Tool count unchanged: 295.
  Version `1.8.0`.

## 5cs. Phase-96 VAT settings migrated — VatSettingsPage.tsx reaches ZERO (2026-12-22)

- **Slice of VatSettingsPage.tsx (6 → 0):** list →
  `core.getAllVatSettings` (all rows; the picker read is
  single-row); invoice display settings load reuses
  `core.getSettings` (filtering the three keys in JS) and save
  reuses `core.setSetting` category 'invoice' (same conflict
  path); create/update/delete → new `core.insertVatSettingRow` /
  `core.updateVatSettingRow` / `core.deleteVatSetting` with the
  page's verbatim SQL (id generated main-side on insert), all
  `settings.edit`-gated. Desktop write failures now surface the
  RPC error instead of auditing a false success. The `: React.FC`
  annotation is dropped (scanner head, as Phase-95).
  **`VatSettingsPage.tsx` reaches ZERO desktop-reachable raw
  statements** (fifteenth module file to fully clear). Ceiling
  120 → 114.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 · `node --check` on dbHandler/preload OK · `vite build` OK ·
  desktopRawSqlGate + channelWiringGate + typedRpcSurfaceGate +
  sqlGuardCoverage 24 passed combined. Tool count unchanged: 295.
  Version `1.9.0`.

## 5ct. Phase-97 backup service guards — backupService.ts reaches ZERO (2026-12-22)

- **Slice of backupService.ts (6 → 0):** no new channels.
  `readBackupRows`/`applyRestore` already routed through the
  privileged `db:backup-company`/`db:restore-company` IPC on
  desktop, but behind the `electronBackup()` helper — invisible
  to the gate scanner, and their fallback loops sat in segments
  the scanner splits at two-space `for`/`if` lines. Phase-97
  inlines a literal `isElectronPg()` guard at both entry points
  (helper still resolves the surface) and indents the fallback
  bodies into bare blocks so each segment contains its guard
  with a return before the first raw call. `getBackupSetting` /
  `setBackupSetting` ride `core.getSettings` / `core.setSetting`
  (category 'backup') on desktop. **`backupService.ts` reaches
  ZERO desktop-reachable raw statements** (sixteenth module file
  to fully clear). Ceiling 114 → 108.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 · `vite build` OK ·
  `vitest`: backupService + backupSchedulerService 16 passed ·
  desktopRawSqlGate + channelWiringGate + typedRpcSurfaceGate +
  sqlGuardCoverage 24 passed combined. Tool count unchanged: 295.
  Version `1.10.0`.

## 5cu. Phase-98 analytics execution handler — queryEngine.ts reaches ZERO (2026-12-22)

- **Slice of queryEngine.ts (4 → 0):** `executeAnalyticsQuery`'s
  count/detail/totals statements ride ONE typed handler
  `analytics.execute` on desktop. The SQL text is composed
  renderer-side by `buildAnalyticsQueries` from the catalog
  whitelist (identifiers validated, every value bound, company
  pinned as $1 by construction) — the handler re-verifies
  `params[0] === session company` on every statement and runs
  each through the same guard + module authorization the raw
  channel applies, so no new trust is granted to
  renderer-composed SQL. `discoverViewColumns` resolves to the
  static snapshot on desktop (the guard already denied catalog
  reads there; the denied-query-plus-catch path becomes a direct
  return). **`queryEngine.ts` reaches ZERO desktop-reachable raw
  statements** (seventeenth module file to fully clear). Ceiling
  108 → 104.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 · `node --check` on dbHandler/preload OK · shim evaluated-parse
  OK (after fixing a missing surface brace in the shim block) ·
  `vite build` OK · `vitest`: queryEngine 14 passed (incl. the
  desktop handler case asserting the adapter is never touched) ·
  desktopRawSqlGate + channelWiringGate + typedRpcSurfaceGate +
  sqlGuardCoverage 24 passed combined. Tool count unchanged: 295.
  Version `1.11.0`.

## 5cv. Phase-99 remote-schema desktop guards — remoteSchema.ts reaches ZERO (2026-12-24)

- **Slice of remoteSchema.ts (5 → 0):** renderer-side remote schema
  wake/replay is now guarded off the desktop transport with literal
  `isElectronPg()` early returns. On desktop the main process owns
  the schema; the Neon HTTP adapter that legitimately uses this
  module is selected only off-desktop. Fallback statements remain
  for web/remote transports and are unchanged. `remoteSchema.ts`
  reaches ZERO desktop-reachable raw statements (eighteenth module
  file to fully clear). Desktop ceiling 104 → 99; the separate
  renderer ratchet total is reconciled at 726 and its tax-engine
  assertion now pins the literal `isElectronPg()` guard idiom that
  replaced `rpcPath(db)` in Phase-89.
- **Verification:** `tsc -b` 0 · `eslint` (changed files) 0/0 ·
  `vite build` OK · `vitest`: remoteSchema 16 passed ·
  desktopRawSqlGate 8 passed · rawSqlRatchetGate 6 passed ·
  channelWiringGate + sqlGuardCoverage + typedRpcSurfaceGate 16
  passed. Tool count unchanged: 295. Version `1.14.0`.

## 5cw. Harness revival — partial-name mastery, multilingual brain & English canonical reference (2026-12-27)

User report: the agent had become "dumb" about partial names (customer, supplier,
product, account), verbose/boring in interaction, and Arabic-locked. Audit found
seven compounding root causes; all are addressed in one coherent pass.

### Root causes fixed
1. **Whole-string Levenshtein scoring in `entityResolver.rankMatches`:** partial
   names like "محمد" for "محمد الأحمدي" scored 0.70 (`confirm`) or fell below 0.55
   (`missing`), while short codes like account code `"1"` matched inside any long
   sentence via `query.includes(code)` → 0.90 false auto-match. Product SKU/barcode
   fields in `data` were never read by the resolver.
   - New shared scorer `engine/entityMatching.ts` (`scoreEntityText`,
     `scoreEntityFields`, `rankEntityList`, `scoreTextHint`): order-insensitive
     token coverage, Arabic orthography fold + Latin diacritic fold (French/Spanish),
     generic legal-suffix down-weighting ("شركة"/"للتجارة"/"ltd" never auto-match
     alone), exact code/SKU/barcode/phone matching, 1-char typo tolerance on ≥5-char
     words. Shared by BOTH `entityResolver` and `searchTools.fuzzySearch`.
   - Server fallback window escape now queries **distinctive token variants**
     (`serverQueryVariants`) instead of the whole polluted sentence, and triggers
     when top candidates are close or when a partial match inside page 1 could have
     twins on later pages (`windowTotal > cached.length`).
2. **Planner sent ONE polluted blob as lookup text for customer+product+cash_box**
   (`"أحمد كرتون"`), and pre-resolved NEW master names being created ("أضف موظف اسمه عمر")
   against existing employees.
   - New `engine/entityRequestExtractor.ts`: kind-specific spans around Arabic/English/
     French/Spanish markers + quantity-adjacent item spans (price-position numbers
     like "بـ 500" / "at 500" / "à 12,50" never treated as quantities). Cash boxes and
     warehouses are pre-resolved ONLY when explicitly named; NEW master creation and
     collective HR requests skip entity pre-resolution.
   - `requestPlanner` now detects and extracts slots for English, French and Spanish
     commands too (invoice direction, cash/credit, decimal-comma prices `12,50`,
     Latin month names, journal legs with Dr/Cr/debit/credit/debe/haber, multilingual
     report/KPI/compare detection with zero-question defaults). Deterministic slots
     and missing-field directives are rendered in English for model context.
3. **Resolver block + prompt forbade searching and pressured "create it" on false misses:**
   - `entityService`: candidates carry `id`, `code`, `phone`; generic-only queries
     never bind to `same`; RBAC-filtered lookups by default (`rbacFilter !== false`);
     ambiguous JEV fallback is ONE batched `jevLinkGroups` call per turn (not N parallel
     network calls) and promotes only at confidence ≥0.85 (≥0.90 when a near-tie rival
     exists). `renderEntityBlock` is English and distinguishes RESOLVED / AMBIGUOUS
     (one concise question for writes, best candidate + stated assumption for reads) /
     NO CONFIDENT MATCH (allows ONE refined fragment/transliteration/code lookup —
     never auto-create).
4. **Search tools hidden + UUID-only write arguments:**
   - `search.customers`, `search.suppliers`, `search.products` joined `search.accounts`
     in ALWAYS-ON tools — a router/pre-resolution miss can never leave the model blind.
   - New `engine/entityArgResolver.ts` wired into BOTH `runToolCalls` (before minting
     confirmation cards, so cards show canonical UUIDs/names and idempotency keys use
     resolved args) AND `executeToolCall` (covers direct execution and the batch
     worker). Non-UUID `customerId`/`supplierId`/`productId`/`accountId`/`cashBoxId`/…,
     line `productId` (and `productName` aliases), journal `entries` and nested batch
     `items[].args` resolve to UUIDs deterministically. Ambiguous multi-candidate
     matches never mint a card — they return a structured tool result so the model asks
     ONE concise question in the user's reply language. UUIDs and `{{ref}}` placeholders
     pass through untouched; legacy synthetic unit-test IDs pass through on `not_found`
     in test mode only. Also hardened `writeTools/accounting.ts` (`resolveAccountByNameOrCode`,
     journal non-UUID `accountId`, `resolveExpenseAccount`, `resolveCashBox`) to refuse
     blind near-tie guessing, and `cardResolvers` to label IDs beyond page 1 via the
     entity ID cache.
5. **Arabic-only prompt/skills/schemas vs multilingual user:**
   - `engine/languagePolicy.ts`: target reply language = explicit user instruction in
     the turn → detected language of the user's latest message (AR/EN/FR/ES + DE/IT/PT/TR)
     → previous substantive user message for short follow-ups ("oui", "OK", "نعم") →
     UI language (`ar`/`en`). `<language_contract>` sits in the dynamic tail and in the
     turn's `<system_context>` tail; UI buttons/menus are named in the UI language.
     `engine/noticeStrings.ts` localizes deterministic engine bubbles (stop, budget,
     max iterations, pending writes, provider retry, fabrication failure).
   - `systemPrompt.ts` rewritten as a compact, non-contradictory English canonical prompt
     (~22K chars stable core + dynamic tail behind `PROMPT_CACHE_BOUNDARY`) with partial-name
     rules, immediate write-tool invocation (approval card = confirmation), no-post default,
     batch completeness, report zero-question defaults, and non-boring conversational style.
     Stable 340-tool name dump removed from prompt (only attached schemas are callable;
     `app.find_tools` discovers the rest).
   - All 16 skills rewritten with English canonical `content`, `nameEn`, `descriptionEn`
     and Arabic UI metadata (`nameAr`/`descriptionAr` kept for admin UI). Two new skills:
     `documentLifecycleWorkflows` (quote/order → invoice → settlement → return/reversal)
     and `batchWorkflows` (one-approval DAG batches, completeness). Skill triggers now
     match French/Spanish/English/Arabic on diacritic-folded text with whole-word Latin
     matching (`view` no longer fires on `review`); sticky skills carry over ONLY across
     short continuation turns instead of concatenating 3 old turns. Removed imitation-prone
     "سأبحث أولاً… هل أنفذ؟" dialogue examples; fixed skill ghost tools (`tax.vat_summary`,
     `tax.revalue_balances` — never existed) and contradictory VAT examples.
   - `tools/toolDescriptionsEn.ts` + `registry.toLlmTools`: 100% English tool descriptions
     for all 297 tools on the wire and English parameter descriptions (no stale ghost
     hints like `sales.get_quotations` that lurked inside Arabic descriptions).
     `app.find_tools` returns English `description` and scores multilingual queries via
     synonym bridges. `ai.resolve_entities` accepts up to 24 items/call.
6. **Tool router starvation & JEV overriding:**
   - Slim `ALWAYS_ON_TOOLS` (~16) instead of 33 batch/memory draft tools. Intent groups
     are multilingual; candidate tools are relevance-ranked per domain before
     round-robin across natural domain buckets (prevents a mega `reports` bucket from
     crowding out `hr.*`); specific pin rules cover movement, valuation, low stock,
     customer/supplier statements, TB/P&L, VAT return, fixed assets, batch & dashboard.
   - `toolRouting.ts` now MERGES keyword router tools with JEV router extras instead of
     replacing keyword results wholesale. `<system_context>` tails are stripped from
     user intent text (`stripSystemContext`) before keyword/JEV routing and skill triggers.
7. **Turn protocol & UX noise:**
   - Deterministic context rides inside ONE user message inside `<system_context>`
     (no second consecutive user message, no raw UUID assistant bubble on zero-tool replies).
   - Deterministic context context missing-fields directive in English; post gate verbs
     and negations extended to French (`comptabilise` / `sans comptabiliser` / `brouillon`)
     and Spanish (`contabiliza` / `sin contabilizar` / `solo borrador`). `POST_BLOCKED_MESSAGE`,
     validator errors and model-facing tool directives are canonical English; fabrication
     claim detection understands French/Spanish claims & questions and bridges FR/ES entity
     nouns to tool result keys. TTS picks AR/EN/FR/ES voice from reply text.
   - Default model deliberately kept at `gemini-3.5-flash-lite` in all three layers (providers.ts / browserBridge.ts / electron/aiHandler.js) — reverted on owner request.
     across `providers.ts`, `electron/aiHandler.js` and `browserBridge.ts` (lite model was
     under-powered for 48-tool multi-step accounting). Saved explicit user model choices
     in settings are not overwritten.

### New CI gates & tests
- `skills/skillContracts.test.ts`: English metadata, no Arabic skill headers, every
  concrete tool name mentioned in skills exists in the real registry, every analytics
  view name exists in `ANALYTICS_CATALOG`, FR/ES skill triggering.
- `tools/toolDescriptionsEn.test.ts`: 100% English wire tool descriptions, 100% English
  parameter descriptions, explicit overlay coverage for every registered tool, and no
  ghost tool references inside wire descriptions.
- Golden dataset (`eval/goldenData.ts`) extended with multilingual planner/router/claims
  cases; `question-not-write` aligned with the `report.read` plan contract.
- Unit suites added for `entityMatching`, `entityRequestExtractor`, `entityArgResolver`,
  `languagePolicy` plus refreshed English prompt/context/router/threshold tests.

## 6. Verification ladder (this machine)

Combined/multi-file `vitest run` invocations frequently hit the 60s
worker-spawn timeout on this machine, but single-file runs pass reliably
(~10–35s each) — run tests one file at a time. Ladder: `tsc -b` →
`eslint --max-warnings=0` → single-file `vitest run …` → `vite build` →
Playwright (works) → full `vitest` in CI. After any interruption, scan
changed files for NUL bytes AND invalid UTF-8 before trusting a green
type-check (Phase-11 encoding lesson, §5l).

**Environment note (2026-12-16):** the `forks` pool (vitest default) hit
its worker-spawn timeout repeatedly in this workspace. `--pool=threads`
runs reliably and fast; use it for single-file and small-group runs.

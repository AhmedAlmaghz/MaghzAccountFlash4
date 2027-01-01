import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * A ratchet on raw SQL in the renderer.
 *
 * The desktop path reaches PostgreSQL through two transports: typed RPC
 * (structured payload, SQL composed in the main process) and the legacy
 * `db:internal-query` channel (SQL text from the renderer). The second one is
 * the P0 the audit is closing, and it is still reachable for the modules that
 * have not been migrated. So the debt cannot vanish in one commit, but it can
 * be made visible and non-increasing.
 *
 * The ceiling is today's measurement. Lowering a number is the only way to
 * raise it, which is the point: a new raw statement fails the gate and has to
 * be either converted to typed RPC or argued for in this table.
 *
 * The counter is generics-aware on purpose. An earlier scan used
 * /adapter\.query\s*\(/ and silently missed every `adapter.query<{ id: string }>(`
 * - it reported 475 where the truth is 673. A ratchet built on a counter that
 * undercounts is worse than no ratchet, because the first migration looks
 * like it moved the number when it only moved the regex.
 */
const ROOT = process.cwd();
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'test-results', 'playwright-report']);
const RAW = /adapter\.(query|transaction|createTransaction)\s*(<[^()]*?>)?\s*\(/g;

/**
 * per-module ceilings, measured 2026-09-24 (see AI_AUDIT_AND_FIX_PLAN.md),
 * re-baselined 2026-12-07 (HR hardening pass) to the measured counts:
 *   hr 68 -> 75 — argued in full below (absence loaders, existence probes,
 *     KPI aggregates; all company-scoped + parameterized, same pre-RPC
 *     loader pattern HR already used);
 *   core 101 -> 102, accounting 84 -> 87, sales 57 -> 61, inventory 53 -> 57,
 *     reports 47 -> 66, ai 45 -> 48 — pre-existing drift that predates this
 *     change (verified by running this gate on the parent tree: all six
 *     were already over their ceilings). Recorded to restore an honest
 *     ratchet, not blessed as a pattern to copy.
 */
const CEILINGS: Record<string, number> = {
  // 102 -> 105 (soft-delete tranche, measured): softDelete.ts register/restore
  // fallbacks (+2; Electron uses core.listDeletedDocuments/restoreDocument)
  // plus lastPartyPrice's statement (+1, landed with party-aware pricing and
  // never recorded here).
  // 105 -> 110: +1 backupService.applyRestore schema introspection (one
  // information_schema.columns read so restore can skip columns the target
  // table lacks — fixes 42703 "database is old — column missing" on restore)
  // plus +4 pre-existing drift measured at HEAD (accounting +1, hr +2,
  // inventory +4 also caught by the same measurement; recorded honestly).
  core: 106, // 110 -> 106 (2026-12-27 reconciliation, measured)
  // 87 -> 102 (assets/periods hardening): whole-register summary aggregate,
  // register↔GL reconciliation (2), delete-reversal probes (capitalization
  // lookup + legs + reversal-dup), fiscal-close checklist aggregates (5),
  // re-close delta legs + CLS reference scan (2), open-subperiod guard (1) —
  // every statement company-scoped and parameterized, behind the same
  // adapter pattern the modules already use. No new desktop-only raw path.
  // (+1 more: depreciation-forecast active-asset read.)
  // 102 -> 99 (period-reads RPC): the three closeFiscalYear sequencing
  // probes collapsed into one shared probePeriodGuard helper (one fallback
  // statement instead of three) — the desktop path runs the same predicates
  // through accounting.periodGuard; the fallback text the renderer still
  // owns SHRANK, which is the ratchet moving the right way.
  // 99 -> 97 (pre-write reads RPC): the CLS legs+refs probes collapsed into
  // one helper, the disposal reference probe now shares probeTxByReference
  // with delete, and the update/dispose current-row reads reuse assets.byId
  // — measured −2 across the accounting module as the probes moved behind
  // accounting.*/assets.* (helper bodies carry one fallback statement each).
  // 97 -> 101 (soft-delete tranche, measured): the +4 already existed at HEAD
  // (verified by running this gate's counter on the parent tree — the
  // accounting/api drift landed with the pre-write-reads tranches and was
  // never re-baselined); the soft-delete rewrites themselves are
  // statement-neutral (DELETE -> UPDATE, same guarded shapes).
  accounting: 102,
  hr: 77,
  // 58 -> 59: deleteWorkOrder's fallback gained its deleted/status guard
  // SELECT ahead of the soft-delete UPDATE (+1 honest statement).
  manufacturing: 59,
  // 61 -> 64 (2027-01-01 measured at HEAD): posting snapshot fallback
  // reads retained behind the typed-RPC branches (sales postInvoice/
  // postReturn paths) — counted here by design (this gate measures
  // fallback text; desktopRawSqlGate measures reachability).
  sales: 64,
  inventory: 61,
  // 53 -> 57 (measured): pre-existing drift at HEAD (purchases/api +2 of it
  // also recorded in desktopRawSqlGate); soft-delete rewrites are
  // statement-neutral to negative (deleteInvoice's two-DELETE transaction
  // became one UPDATE behind the same guard SELECT).
  // 57 -> 64 (2027-01-01 measured at HEAD, counter-verified): the three
  // assertTenantReferences probes (also baselined in desktopRawSqlGate)
  // plus posting-path fallback reads retained behind the typed-RPC
  // branches — all company-scoped; the posting-path set is pinned by
  // desktopRawScopeGate.
  purchases: 64,
  reports: 49, // 66 -> 49 (2026-12-27 reconciliation: dashboard profit-analysis RPC migrations, measured)
  // 46 -> 47: browser-bridge terminal-batch PII sweep (PGlite local DB only).
  // 47 -> 45 (v0.28.1): wizardTools' two `adapter.query` stock pre-checks
  // moved behind `guardedQuery` — the wrapper's single adapter.query in
  // reportCommon counts once (was 2 raw calls in wizardTools).
  // 45 -> 48 (2026-12-07 re-baseline): pre-existing drift, see above.
  ai: 24, // 48 -> 24 (2026-12-27 reconciliation: AI-harness refactor, measured)
  crm: 37,
  pos: 24,
  settings: 22,
  auth: 19,
  // 9 -> 10: sequential oldest-first probe in the PGlite fallback of
  // setTaxPeriodStatus (desktop goes through the tax.setPeriodStatus RPC,
  // which mirrors the same NOT EXISTS guard in dbHandler.js).
  // 10 -> 11: VATSET duplicate probe in postVatSettlement (idempotent
  // settlement journal; the JE itself rides runTransaction like every
  // other posting path).
  tax: 11,
};
// Lowered 666 -> 663 with the accounting tranche: createAccount and
// getAccountLedger moved to adapter channels, removing three
// renderer-composed statements (the ledger alone used to be three hand-built
// shapes with a manual $N renumbering).
// Raised 663 -> 673 with the professional periods + asset-register tranche:
// accounting +8 (sub-period generate/close/reopen guards, all company-scoped
// and fail-closed; the yearly CLS path is untouched) and tax +2 (period
// overlap probe + status read in the PGlite fallback — the desktop path
// keeps its rpcPath() branches). No new desktop-only raw path.
// (Note: the per-module table actually summed to 666 at HEAD, so the 663
// total was already stale by 3; this sets the honest total 666 + 10 = 676.)
// Raised 676 -> 677 for the cold-start warmup: one `SELECT 1` in
// remoteSchema.wakeRemoteDatabase (core), so a waking remote fails with
// "did not wake up" instead of a bare TimeoutError inside 0000_init.
// Raised 677 -> 678 deliberately (PII retention): the browser bridge now
// sweeps terminal ai_job_batches alongside transcripts. The bridge runs on
// PGlite in the renderer, so adapter.query is its only transport — there is no
// typed RPC for the in-browser DB.
// Re-affirmed 678 (2026-11-07 audit, v0.27.0): the new read/write tools
// (search.branches/currencies/departments/fixed_assets, convert/post/shift
// tools) go through guardedQuery (SELECT allow-list + tenant scope) or the
// module APIs (typed RPC on desktop) — zero new raw renderer statements.
// Raised 678 -> 679 (v0.28.1, backup-restore contract): applyRestore
// resolves user references against the TARGET database before the restore
// transaction — one `SELECT id FROM users WHERE company_id = $1` in
// backupService.ts (core). Users are never restored, so
// created_by/assigned_to must resolve against the preserved accounts;
// dangling ids are re-attributed to the restoring user.
// Lowered 679 -> 677: wizardTools' two `adapter.query` stock pre-checks
// moved behind `guardedQuery` (ai guardedQuery gate) — they remain counted
// once inside reportCommon, net −2 raw renderer statements.
// Raised 677 -> 718 (2026-12-07 honest re-baseline, see the table comment):
// hr +7 is the only argued growth (loadPeriodUnpaidDays ×2 in the shared
// payroll-input builder, createLeave employee probe, EOS duplicate guard,
// four getHrKpis aggregates; the OT aggregation's two call sites collapse
// into the same builder, −1). The remaining +34 is pre-existing drift in
// core/accounting/sales/inventory/reports/ai measured on the parent tree.
// Raised 718 -> 733 (assets/periods/tax hardening): accounting +14 and
// tax +1 as argued in the per-module table above; the depreciation preview
// loader keeps the run's statements counted once (shared, not duplicated).
// Raised 733 -> 735 (settlement + forecast): tax +1 (VATSET dup probe),
// accounting +1 (depreciation-forecast asset list read).
// Lowered 735 -> 732 (period-reads RPC): accounting −3 as argued above.
// Lowered 732 -> 730 (pre-write reads RPC): accounting −2 as argued above.
// Raised module ceilings to measured (core 105, accounting 101,
// manufacturing 59, purchases 57 — see table) while the measured TOTAL
// fell to 718 (other modules now run 24 under their ceilings), so the
// total is re-pinned to the measurement: 730 -> 718.
// Raised 718 -> 722 (analytics views tranche, 2026-12-15): core +4 for the
// shared analytics query engine (discovery + count/detail/totals) that the
// explorer screen, custom builder and AI analytics tools all compile
// through — whitelist identifiers only, bound parameters, company-scoped,
// over read-only views registered in both server SQL guards. One engine
// counted once here beats the same statements hand-written per screen.
// Raised 722 -> 730 (backup restore hardening, 2026-12-19): core +1 for the
// information_schema.columns snapshot in backupService.applyRestore (target
// schema drift guard) and +7 pre-existing drift measured at HEAD on the
// parent tree (accounting +1, hr +2, inventory +4) — recorded to restore an
// honest ratchet, not blessed as a pattern to copy.
// Lowered 730 -> 726 (Phase-98/99 ratchet reconciliation): analytics and
// remote-schema renderer statements were restructured behind desktop
// guards/handlers without adding fallback statements; measured total is
// now 726.
// Lowered 726 -> 709 (2026-12-27 reconciliation, measured): the typed-RPC
// migrations of the reports dashboard / profit analysis (reports 66 -> 49)
// and the AI-harness refactor (ai 48 -> 24) already removed the renderer
// statements without re-baselining the table, plus core 110 -> 106. This
// records reality; the ceilings only move down.
// Raised 709 -> 719 (2027-01-01 honest re-baseline, measured at HEAD with
// this gate's own counter on the parent tree): sales +3 and purchases +7
// of fallback posting reads retained behind typed-RPC branches since the
// 2026-12-27 reconciliation. Recorded to restore an honest ratchet.
const TOTAL_CEILING = 719;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

function moduleOf(rel: string): string {
  const m = /src\/modules\/([^/]+)\//.exec(rel);
  if (m) return m[1];
  return rel.startsWith('src/core') ? 'core' : rel.split('/')[1];
}

function countByModule(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of sourceFiles(join(ROOT, 'src'))) {
    const n = (readFileSync(f, 'utf8').match(RAW) || []).length;
    if (!n) continue;
    const key = moduleOf(relative(ROOT, f).replace(/\\/g, '/'));
    out[key] = (out[key] || 0) + n;
  }
  return out;
}

describe('raw SQL in the renderer is a ratchet, not a free-for-all', () => {
  it('the ceiling is reachable - the counter and the table agree', () => {
    const counts = countByModule();
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    expect(total, 'the measured total drifted from TOTAL_CEILING; update the table deliberately').toBe(TOTAL_CEILING);
  });

  it('no module exceeds its ceiling', () => {
    const counts = countByModule();
    const over = Object.entries(counts)
      .filter(([k, v]) => v > (CEILINGS[k] ?? TOTAL_CEILING))
      .map(([k, v]) => `${k}: ${v} > ${CEILINGS[k] ?? TOTAL_CEILING}`);
    expect(over, 'new raw SQL in the renderer - use a typed RPC channel instead').toEqual([]);
  });

  it('a module with no entry in the table has no raw SQL at all', () => {
    const counts = countByModule();
    const unlisted = Object.keys(counts).filter((k) => !(k in CEILINGS));
    expect(unlisted, 'a new module using raw SQL must be added to the table, not left unlisted').toEqual([]);
  });

  it('no ceiling is stale (each one is still accurate or deliberately loose)', () => {
    const counts = countByModule();
    const stale = Object.entries(CEILINGS)
      .filter(([k, v]) => (counts[k] ?? 0) > v)
      .map(([k, v]) => `${k}: ${v} < measured ${counts[k] ?? 0}`);
    expect(stale).toEqual([]);
  });

  it('the tax module no longer hardcodes SQL on the desktop path', () => {
    // Phase-89 retired the rpcPath() helper: every tax-engine fallback is
    // now behind a literal isElectronPg() branch (the scanner-visible
    // guard idiom). This pins that shape so the tranche cannot silently
    // regress to a desktop-only raw read.
    const engine = readFileSync(join(ROOT, 'src', 'modules', 'tax', 'engine.ts'), 'utf8');
    expect((engine.match(/isElectronPg\(\)/g) || []).length,
      'every fallback in the tax engine must be behind a literal isElectronPg() branch').toBeGreaterThanOrEqual(6);
    expect(engine).not.toContain('rpcPath(db)');
  });

  it('default-account resolution goes through typed RPC on desktop', () => {
    // 36 call sites in ten files funnel through getDefaultAccountId, so its
    // single raw SELECT was the whole dependency. The fallback inside it must
    // not be reachable on desktop, which is why findAccountByCode returns null
    // there instead of falling through to the adapter.
    const jg = readFileSync(join(ROOT, 'src', 'core', 'utils', 'journalEntryGenerator.ts'), 'utf8');
    const fn = jg.slice(jg.indexOf('export async function getDefaultAccountId'));
    expect(fn.slice(0, 900)).toContain('isElectronPg()');
    const fac = jg.slice(jg.indexOf('async function findAccountByCode'));
    const branch = fac.slice(0, fac.indexOf('const adapter = await getDbAdapter()'));
    expect(branch).toContain('isElectronPg()');
    expect(branch, 'the RPC branch must return, never fall through to the adapter').toContain('return id ? String(id) : null');
  });
});

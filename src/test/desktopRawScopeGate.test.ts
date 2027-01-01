import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { buildJournalEntryStatement } from '@/core/database/tx';
import { buildFifoRestoreStatement } from '@/core/utils/valuation';

/**
 * Permanent gate for the desktop raw-SQL tenant scope validator.
 *
 * Production break (2027-01-01): posting a sales return on desktop —
 * screen and AI agent alike — failed EVERY time with "Cross-company
 * access denied". Two apex statements of every document-posting batch
 * were false-rejected by rawTenantScopeIsValid in electron/dbHandler.js:
 *   1. the flip+sentinel atomic draft gate (multi-table CTE whose
 *      journal_entries leg scopes positionally via INSERT...SELECT), and
 *   2. every buildJournalEntryStatement insert (its VALUES list leads
 *      with `(SELECT id FROM new_tx)`, and the validator's `[^)]*` tuple
 *      regex truncated there).
 * The web/PGlite paths never cross this guard, and the e2e shim
 * re-implements company resolution itself — so only the shipped desktop
 * main process ever exercised it.
 *
 * The REAL validator segment is extracted from dbHandler.js (not
 * re-typed), and the SQL under test is extracted from the shipped
 * renderer sources / real builders, so this gate tracks production.
 */

const DBH = readFileSync(resolve(__dirname, '../../electron/dbHandler.js'), 'utf8');
const SALES_API = readFileSync(resolve(__dirname, '../modules/sales/api.ts'), 'utf8');
const PURCHASES_API = readFileSync(resolve(__dirname, '../modules/purchases/api.ts'), 'utf8');
const USER_VALIDATOR = readFileSync(resolve(__dirname, '../core/utils/userIdValidator.ts'), 'utf8');

function loadValidators() {
  const marks = ['const SQL_MODULE_TABLE_RULES', 'CTE_NAME_PATTERN', 'TABLE_TARGET_PATTERN', 'WRITE_TARGET_PATTERN'];
  const starts = marks.map((m) => DBH.indexOf(m)).filter((i) => i >= 0);
  const start = Math.min(...starts);
  const end = DBH.indexOf('function assertSqlAuthorized');
  if (start < 0 || end < 0) throw new Error('validator segment anchors not found in dbHandler.js');
  const segment = DBH.slice(start, end);
  const ctx = vm.createContext({ console });
  return vm.runInContext(
    segment + '\n;({ rawTenantScopeIsValid, rawChildScopeIsValid, extractTableNames, RAW_SQL_TENANT_TABLES, RAW_SQL_CHILD_TABLES, WRITE_TARGET_PATTERN });',
    ctx,
  ) as {
    rawTenantScopeIsValid: (sql: string, params: unknown[], cid: string, tables: string[]) => boolean;
    rawChildScopeIsValid: (sql: string, params: unknown[], cid: string, child: string[], scoped?: string[]) => boolean;
    extractTableNames: (sql: string) => Set<string>;
    RAW_SQL_TENANT_TABLES: Set<string>;
    RAW_SQL_CHILD_TABLES: Set<string>;
    WRITE_TARGET_PATTERN: RegExp;
  };
}

const V = loadValidators();

// Anchor strings are concatenated so the desktopRawSqlGate scanner (which
// regex-counts adapter calls across src/) does not mistake these search
// anchors in a TEST file for reachable production raw SQL.
const REVRES_ANCHOR = 'const revRes = await adapter' + '.query(';
const SRCRES_ANCHOR = 'const srcRes = await adapter' + '.query(';

function templateAfter(anchor: string, source: string): string {
  const at = source.indexOf(anchor);
  if (at < 0) throw new Error(`anchor not found: ${anchor}`);
  const open = anchor.includes('`') ? at + anchor.indexOf('`') + 1 : source.indexOf('`', at) + 1;
  const close = source.indexOf('`', open);
  if (close < 0) throw new Error(`unterminated template after: ${anchor}`);
  return source.slice(open, close);
}

const COMPANY = '11111111-1111-4111-8111-111111111111';
const FOREIGN = '99999999-9999-4999-8999-999999999999';
const ID = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const ACCT = '44444444-4444-4444-8444-444444444444';

function scopeOk(sql: string, params: unknown[], companyId: string = COMPANY): boolean {
  const tables = [...V.extractTableNames(sql)].filter((t) => V.RAW_SQL_TENANT_TABLES.has(t));
  const targets = [...String(sql).toLowerCase().matchAll(V.WRITE_TARGET_PATTERN)].map((m) => m[1]);
  const childTables = targets.filter((t) => V.RAW_SQL_CHILD_TABLES.has(t));
  const isWrite = /\b(insert|update|delete|merge)\b/i.test(sql);
  return (
    V.rawTenantScopeIsValid(sql, params, companyId, tables) &&
    (!isWrite || V.rawChildScopeIsValid(sql, params, companyId, childTables, tables))
  );
}

function jeStatement() {
  return buildJournalEntryStatement(COMPANY, {
    reference: 'SRT-1',
    description: 'x',
    date: '2026-12-01',
    totalAmount: 100,
    entries: [
      { accountId: ACCT, debit: 100, credit: 0, partyType: 'customer', partyId: ID },
      { accountId: ACCT, debit: 0, credit: 100 },
    ],
    sourceType: 'sales_return',
    sourceId: ID,
  });
}

describe('desktop raw-SQL tenant scope (sales/purchases return posting path)', () => {
  it('accepts the COGS-reversal read (revRes) as shipped', () => {
    const sql = templateAfter(REVRES_ANCHOR, SALES_API);
    expect(scopeOk(sql, [ID, COMPANY])).toBe(true);
  });

  it('accepts the source-invoice cost read (srcRes) as shipped', () => {
    const sql = templateAfter(SRCRES_ANCHOR, SALES_API);
    expect(scopeOk(sql, [ID, COMPANY])).toBe(true);
  });

  it('accepts all four atomic flip gates (sales/purchase × invoice/return)', () => {
    for (const [source, anchor] of [
      [SALES_API, 'sql: `WITH flip AS (UPDATE sales_invoices'],
      [SALES_API, 'sql: `WITH flip AS (UPDATE sales_returns'],
      [PURCHASES_API, 'sql: `WITH flip AS (UPDATE purchase_invoices'],
      [PURCHASES_API, 'sql: `WITH flip AS (UPDATE purchase_returns'],
    ] as const) {
      const sql = templateAfter(anchor, source);
      expect(scopeOk(sql, [ID, COMPANY, USER, ACCT]), anchor).toBe(true);
    }
  });

  it('accepts the shared journal-entry insert builder (CTE-led VALUES)', () => {
    const je = jeStatement();
    expect(scopeOk(je.sql, je.params)).toBe(true);
  });

  it('accepts the FIFO restore insert', () => {
    const fifo = buildFifoRestoreStatement(COMPANY, {
      productId: ID, warehouseId: ACCT, qty: 3, unitCost: 10, receivedDate: '2026-12-01', sourceRef: 'SRT-1',
    })!;
    expect(scopeOk(fifo.sql, fifo.params)).toBe(true);
  });

  it('accepts the customer balance update and the user existence probe', () => {
    const postReturnAt = SALES_API.indexOf('async postReturn');
    const custSql = templateAfter('sql: `UPDATE customers SET balance = balance - $1', SALES_API.slice(postReturnAt));
    expect(scopeOk(custSql, [100, ID, COMPANY, USER])).toBe(true);

    const probeSql = templateAfter('SELECT 1 FROM users', USER_VALIDATOR);
    expect(scopeOk(probeSql, [USER, COMPANY])).toBe(true);
  });

  it('still rejects foreign-company bindings (fail-closed controls)', () => {
    const je = jeStatement();
    const foreignParams = je.params.map((p) => (p === COMPANY ? FOREIGN : p));
    expect(scopeOk(je.sql, foreignParams)).toBe(false);

    const flipSql = templateAfter('sql: `WITH flip AS (UPDATE sales_returns', SALES_API);
    expect(scopeOk(flipSql, [ID, FOREIGN, USER, ACCT])).toBe(false);

    const revSql = templateAfter(REVRES_ANCHOR, SALES_API);
    expect(scopeOk(revSql, [ID, FOREIGN])).toBe(false);
  });
});

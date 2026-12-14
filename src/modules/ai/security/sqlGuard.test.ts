import { describe, it, expect } from 'vitest';
import { assertSqlOperation, extractTableNames, guardSqlQuery } from './sqlGuard';

describe('sqlGuard', () => {
  it('accepts a simple SELECT for an allowed table', () => {
    const r = assertSqlOperation('SELECT * FROM customers WHERE company_id = $1');
    expect(r.ok).toBe(true);
  });

  it('rejects a non-SELECT statement', () => {
    const r = assertSqlOperation('DELETE FROM customers WHERE id = $1');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('SELECT');
  });

  it('rejects a table not in the allow-list', () => {
    const r = assertSqlOperation('SELECT * FROM secret_logs WHERE company_id = $1');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('secret_logs');
  });

  it('rejects multi-statement SQL', () => {
    const r = assertSqlOperation('SELECT * FROM customers; DROP TABLE customers;');
    expect(r.ok).toBe(false);
  });

  it('rejects a SELECT without company_id tenant scope', () => {
    const r = assertSqlOperation('SELECT * FROM customers WHERE is_active = true');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('company_id');
  });

  // ── Phase-4 bypass corpus ────────────────────────────────────────────
  it('rejects the word company_id without a parameterized predicate', () => {
    expect(assertSqlOperation("SELECT * FROM customers WHERE created_by = 'company_id'").ok).toBe(false);
    expect(assertSqlOperation('SELECT company_id FROM customers').ok).toBe(false);
    expect(assertSqlOperation('SELECT * FROM customers WHERE company_id IS NOT NULL').ok).toBe(false);
    expect(assertSqlOperation("SELECT * FROM customers WHERE company_id = 'fixed-uuid'").ok).toBe(false);
  });

  it('verifies the bound parameter equals the session company', () => {
    const sql = 'SELECT * FROM customers WHERE company_id = $1';
    expect(assertSqlOperation(sql, { params: ['co-A'], companyId: 'co-A' }).ok).toBe(true);
    const wrong = assertSqlOperation(sql, { params: ['co-B'], companyId: 'co-A' });
    expect(wrong.ok).toBe(false);
    expect(wrong.ok === false && wrong.reason).toContain('does not match');
    // Predicate on $2 (diagnosticTools pattern) verifies against $2.
    const sql2 = 'SELECT * FROM sales_invoices i WHERE i.id = $1 AND i.company_id = $2';
    expect(assertSqlOperation(sql2, { params: ['inv-1', 'co-A'], companyId: 'co-A' }).ok).toBe(true);
    expect(assertSqlOperation(sql2, { params: ['co-A', 'inv-1'], companyId: 'co-A' }).ok).toBe(false);
  });

  it('rejects comma-join smuggling of a non-allowlisted table', () => {
    const r = assertSqlOperation('SELECT * FROM customers, secret_logs WHERE company_id = $1');
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain('secret_logs');
    expect(extractTableNames('SELECT * FROM customers, suppliers WHERE company_id = $1')).toEqual(
      new Set(['customers', 'suppliers']),
    );
  });

  it('rejects schema-qualified and quoted non-allowlisted tables', () => {
    expect(assertSqlOperation('SELECT * FROM public.secret_logs WHERE company_id = $1').ok).toBe(false);
    expect(assertSqlOperation('SELECT * FROM "secret_logs" WHERE company_id = $1').ok).toBe(false);
    expect(assertSqlOperation('SELECT * FROM public.customers WHERE company_id = $1').ok).toBe(true);
  });

  it('rejects sensitive columns, dangerous functions, SELECT INTO, tautologies, locking', () => {
    expect(assertSqlOperation('SELECT password_hash FROM users WHERE company_id = $1').ok).toBe(false);
    expect(assertSqlOperation('SELECT value FROM settings WHERE company_id = $1 AND api_key = $2').ok).toBe(false);
    expect(assertSqlOperation('SELECT pg_sleep(5) FROM customers WHERE company_id = $1').ok).toBe(false);
    expect(assertSqlOperation('SELECT * INTO backup FROM customers WHERE company_id = $1').ok).toBe(false);
    expect(assertSqlOperation('SELECT * FROM customers WHERE company_id = $1 OR 1=1').ok).toBe(false);
    expect(assertSqlOperation('SELECT * FROM customers WHERE company_id = $1 FOR UPDATE').ok).toBe(false);
  });

  it('accepts analytics views only with a bound tenant predicate (Phase 4)', () => {
    const sql = 'SELECT invoice_number, total_amount FROM v_sales_invoices_full WHERE company_id = $1::uuid AND is_deleted = false LIMIT $2';
    expect(assertSqlOperation(sql, { params: ['co-A', 50], companyId: 'co-A' }).ok).toBe(true);
    expect(assertSqlOperation(sql, { params: ['co-B', 50], companyId: 'co-A' }).ok).toBe(false);
    expect(assertSqlOperation('SELECT * FROM v_monthly_sales_summary WHERE company_id = $1', { params: ['co-A'], companyId: 'co-A' }).ok).toBe(true);
    // A look-alike non-catalog view stays rejected.
    expect(assertSqlOperation('SELECT * FROM v_secret_view WHERE company_id = $1').ok).toBe(false);
  });

  it('appends LIMIT 1000 when absent, keeps an existing LIMIT', () => {
    const unbounded = guardSqlQuery('SELECT * FROM customers WHERE company_id = $1');
    expect(unbounded.ok && unbounded.sql).toContain('LIMIT 1000');
    const bounded = guardSqlQuery('SELECT * FROM customers WHERE company_id = $1 LIMIT 5');
    expect(bounded.ok && bounded.sql).not.toContain('LIMIT 1000');
    // Existing behavior preserved for the common case.
    expect(assertSqlOperation('SELECT * FROM customers WHERE company_id = $1').ok).toBe(true);
  });
});

describe('extractTableNames', () => {
  it('extracts the queried table', () => {
    expect(extractTableNames('SELECT * FROM customers')).toContain('customers');
  });

  it('excludes CTE aliases', () => {
    const names = extractTableNames('WITH cust AS (SELECT * FROM customers) SELECT * FROM cust');
    expect(names.has('cust')).toBe(false);
    expect(names.has('customers')).toBe(true);
  });
});

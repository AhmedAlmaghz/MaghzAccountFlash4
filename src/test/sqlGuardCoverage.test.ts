import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractTableNames, SQL_MODULE_TABLE_RULES } from '@root/api/_lib/relayGuard.js';

/**
 * Phase-54 regression: three latent desktop-PG guard failures found by a
 * static audit (same class as the Phase-39 ai_usage_log outage):
 *  1. stock_adjustment_lines was missing from SQL_MODULE_TABLE_RULES in
 *     BOTH guards, so every getStockAdjustments RPC (which embeds a
 *     lines subquery) died with "SQL operation not permitted" on
 *     ElectronPG/relay while PGlite silently worked.
 *  2. extractTableNames read EXTRACT(YEAR FROM NOW()) and
 *     EXTRACT(MONTH FROM a.date) as tables `now`/`a` — breaking
 *     core.getNextDocumentNumber and hr.getAttendance the same way.
 *  3. tax.setContext (paramCount 2 vs 3 params) and
 *     core.getNextDocumentNumber (1 vs 3) were rejected by the RPC
 *     wrapper's parameter-count check before ever reaching SQL.
 * dbHandler.js cannot be imported here (electron imports), so its side
 * is pinned by static text assertions; relayGuard is imported live.
 */
const ROOT = process.cwd();
const dbHandlerSrc = readFileSync(join(ROOT, 'electron/dbHandler.js'), 'utf8');

describe('SQL guard coverage (Phase-54)', () => {
  it('extractTableNames ignores EXTRACT qualifiers and function tables', () => {
    const attendance = extractTableNames(
      `SELECT a.*, e.full_name AS employee_name FROM attendance a JOIN employees e ON a.employee_id = e.id
       WHERE a.company_id = $1 AND EXTRACT(MONTH FROM a.date) = $2 AND EXTRACT(YEAR FROM a.date) = $3 ORDER BY a.date DESC`,
    );
    expect([...attendance].sort()).toEqual(['attendance', 'employees']);

    const numbering = extractTableNames(
      `WITH bumped AS (UPDATE document_sequences
         SET current_number = CASE WHEN year_reset AND COALESCE(period_year, EXTRACT(YEAR FROM NOW())::int) <> EXTRACT(YEAR FROM NOW())::int THEN starting_number ELSE current_number + increment_step END
         WHERE company_id = $1 AND document_type = $2 RETURNING *)
       SELECT row_to_json(bumped) AS sequence FROM bumped`,
    );
    expect(numbering.has('document_sequences')).toBe(true);
    expect(numbering.has('now')).toBe(false);
    expect(numbering.has('bumped')).toBe(false);

    const unnestInsert = extractTableNames(
      `INSERT INTO settings (company_id, key, value, category)
       SELECT $1::uuid, u.key, u.value, 'tax' FROM unnest($2::text[], $3::text[]) AS u(key, value)
       ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value`,
    );
    expect([...unnestInsert]).toEqual(['settings']);
  });

  it('schema-qualified refs resolve to the table after the dot', () => {
    const names = extractTableNames('SELECT * FROM public.accounts a WHERE a.company_id = $1');
    expect(names.has('accounts')).toBe(true);
  });

  it('a sibling CTE with no space after the comma is not read as a table (`FROM ins` bug)', () => {
    // The invoice-creation RPCs end with `,ins AS (SELECT id FROM inv)` — the
    // comma has no trailing space, so the old `,\s+` pattern missed the CTE
    // and `FROM ins` was rejected as a rule-less table: desktop conversion
    // (quotation→invoice, order→invoice) died with "SQL operation not permitted".
    const names = extractTableNames(
      `WITH inv AS (INSERT INTO sales_invoices (company_id) VALUES ($1::uuid) RETURNING id)
       ,ins AS (SELECT id FROM inv)
       SELECT id FROM ins
       UNION ALL
       SELECT id FROM sales_invoices WHERE company_id = $1::uuid AND NOT EXISTS (SELECT 1 FROM ins)
       LIMIT 1`,
    );
    expect(names.has('ins')).toBe(false);
    expect(names.has('inv')).toBe(false);
    expect([...names].sort()).toEqual(['sales_invoices']);

    // Same shape for purchase invoices.
    const purchaseNames = extractTableNames(
      `WITH inv AS (INSERT INTO purchase_invoices (company_id) VALUES ($1::uuid) RETURNING id)
       ,ins AS (SELECT id FROM inv)
       SELECT id FROM ins UNION ALL SELECT id FROM purchase_invoices WHERE company_id = $1::uuid LIMIT 1`,
    );
    expect([...purchaseNames].sort()).toEqual(['purchase_invoices']);

    // dbHandler mirror carries the comma-tolerant pattern too (static pin:
    // dbHandler cannot be imported here because of its electron imports).
    expect(dbHandlerSrc).toContain('const CTE_NAME_PATTERN = /(?:\\bwith\\s+|,\\s*)([a-z_][a-z0-9_]*)\\s+as\\s*\\(/gi;');
  });

  it('stock_adjustment_lines is authorized in the relay guard rules', () => {
    const all = SQL_MODULE_TABLE_RULES.flatMap((r) => r.tables);
    expect(all).toContain('stock_adjustment_lines');
    // And the adjustments SELECT (with lines subquery) extracts cleanly.
    const names = extractTableNames(
      `SELECT sa.*, (SELECT json_agg(sal.id) FROM stock_adjustment_lines sal WHERE sal.adjustment_id = sa.id) AS lines
       FROM stock_adjustments sa LEFT JOIN products p ON p.id = sa.product_id`,
    );
    expect(names.has('stock_adjustments')).toBe(true);
    expect(names.has('stock_adjustment_lines')).toBe(true);
    for (const t of names) expect(all).toContain(t);
  });

  it('Phase-55: every fixed-paramCount RPC declares its literal params length', () => {
    // Split a params-array body on top-level commas (strings/brackets aware).
    const splitTopLevel = (text: string): string[] => {
      const parts: string[] = [];
      let depth = 0;
      let cur = '';
      let inStr: string | null = null;
      let esc = false;
      for (const ch of text) {
        if (inStr) {
          cur += ch;
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === inStr) inStr = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; cur += ch; continue; }
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        if (ch === ')' || ch === ']' || ch === '}') depth--;
        if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
        cur += ch;
      }
      if (cur.trim()) parts.push(cur);
      return parts.filter((p) => p.trim());
    };

    const starts = [...dbHandlerSrc.matchAll(/registerRpc\('([^']+)'/g)];
    const mismatches: string[] = [];
    for (let i = 0; i < starts.length; i++) {
      const name = starts[i][1];
      const block = dbHandlerSrc.slice(starts[i].index, i + 1 < starts.length ? starts[i + 1].index : undefined);
      const pc = block.match(/paramCount:\s*(\d+|null)/)?.[1];
      if (!pc || pc === 'null') continue;
      const declared = Number(pc);
      for (const m of block.matchAll(/params:\s*\[([\s\S]*?)\]/g)) {
        const len = splitTopLevel(m[1]).length;
        if (len !== declared) mismatches.push(`${name}: declared ${declared}, literal params ${len}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('dbHandler mirror carries the same registrations (static pin)', () => {
    expect(dbHandlerSrc).toMatch(/tables:\s*\[[^\]]*'stock_adjustment_lines'/);
    expect(dbHandlerSrc).toContain("'stock_adjustment_lines', { parentTable: 'stock_adjustments', foreignKey: 'adjustment_id' }");
    expect(dbHandlerSrc).toMatch(/SQL_NON_TABLE_TOKENS = new Set\(\[[^\]]*'unnest'/);
    // Parameter counts must match the params arrays the composes return.
    expect(dbHandlerSrc).toMatch(/registerRpc\('tax\.setContext', \{\s*\n\s*paramCount: 3,/);
    expect(dbHandlerSrc).toMatch(/registerRpc\('core\.getNextDocumentNumber', \{\s*\n\s*paramCount: 3,/);
  });
});

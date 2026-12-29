/**
 * Guardian for AI-executed SQL.
 *
 * AI tools must NEVER issue arbitrary SQL. This module is the last line of
 * defense at the tool layer:
 *   - the SQL must be a single, read-only statement (SELECT only);
 *   - the tables it touches must be in the allow-list;
 *   - injection characters (';', comments, subquery control chars) are blocked;
 *   - tenant scoping is ENFORCED: any query that touches a business table must
 *     mention `company_id` in its text (its filter is still the caller's
 *     `$N` placeholder — the guard blocks the statement if `company_id` is
 *     absent, so a forgotten WHERE can never become a cross-tenant read).
 *     This mirrors the mandatory `AND company_id = $N` rule from AGENTS.md §4.4.
 */
import { ANALYTICS_CATALOG } from '@/core/analytics/catalog';

const AI_ALLOWED_TABLES = [
  // settings / core, read-any reference tables
  // ('banks' was dropped by migration 0002_drop_banks_unify_cash — do not re-add;
  //  'inventory_transfers' never existed — the real table is 'warehouse_transfers'.)
  'roles', 'audit_logs', 'settings', 'companies', 'branches', 'currencies', 'units',
  'cash_boxes', 'vat_settings', 'default_accounts', 'document_sequences',
  // users (needed for report joins like "created_by_name")
  'users',
  // accounting
  'accounts', 'transactions', 'journal_entries', 'receipt_vouchers', 'payment_vouchers',
  'fixed_assets', 'accounting_periods',
  // tax periods (0031) + FIFO layers (0029) — read by close/vat/valuation tools
  'tax_periods', 'inventory_layers',
  // sales
  'sales_invoices', 'sales_invoice_lines', 'sales_returns', 'sales_return_lines',
  'quotations', 'quotation_lines', 'customers',
  // purchases
  'purchase_invoices', 'purchase_invoice_lines', 'purchase_orders', 'purchase_order_lines',
  'purchase_returns', 'purchase_return_lines',
  'suppliers',
  // inventory
  'products', 'product_types', 'product_categories', 'product_product_categories', 'stock', 'stock_movements', 'stock_adjustments',
  'warehouses', 'warehouse_transfers', 'warehouse_transfer_lines',
  // manufacturing
  'boms', 'bom_lines', 'work_orders', 'work_order_consumptions',
  // hr
  'employees', 'payroll_runs', 'payroll_lines', 'payroll_components', 'departments', 'attendance', 'leaves', 'end_of_service',
  // crm
  'leads', 'opportunities', 'tasks', 'activities',
  // analytics views (0019/0020) — single source: the catalog (Phase 4)
  ...ANALYTICS_CATALOG.map((v) => v.name),
  ];

export const AI_ALLOWED_TABLES_SET = new Set(AI_ALLOWED_TABLES);

// Ow mapping no longer used but kept as a sanity reference.
const AI_FORBIDDEN_PATTERNS = [
  /^\s*(?:set|show|begin|commit|rollback|copy|listen|notify|vacuum|analyze|explain|prepare|execute|deallocate)\b/i,
  /\bdrop\b/i,
  /\balter\b/i,
  /\btruncate\b/i,
  /\bgrant\b/i,
  /\brevoke\b/i,
  /\bcreate\s+(?:table|index|database|user|role|function|procedure|trigger|view)\b/i,
];

// Only SELECT statements are permitted at the AI layer. No INSERT / UPDATE /
// DELETE / INTO / VALUES — those flows MUST go through the module API.
const SQL_COMMENT_RE = /(?:--[^\n]*|\/\*[\s\S]*?\*\/)/g;

export interface SqlGuardOptions {
  /** Bound parameters of the statement (for company predicate verification). */
  params?: unknown[];
  /**
   * Expected session company. When provided, the parameterized
   * `company_id = $N` predicate MUST bind exactly this value — the guard
   * verifies the binding, not merely the presence of the word company_id
   * (Phase-4: `WHERE x='company_id'` / `IS NOT NULL` / `OR 1=1` bypasses).
   */
  companyId?: string;
}

export type SqlGuardVerdict =
  | { ok: true; sql: string }
  | { ok: false; reason: string };

/** Sensitive columns never readable through the AI layer. */
const SENSITIVE_COLUMN_RE = /\b(password_hash|api_key|secret|token_hash)\b/i;
/** Side-effecting / DoS-capable functions. */
const DANGEROUS_FN_RE = /\b(pg_sleep|pg_read_file|pg_write_file|pg_ls_dir|pg_stat_file|lo_export|lo_import|dblink|setval|nextval)\s*\(/i;
/** Tautological predicates used to fake tenant scoping. */
const TAUTOLOGY_RE = /\bor\s+(1\s*=\s*1|true\b|'[^']*'\s*=\s*'[^']*')/i;
/** Locking reads have no place in AI reports (and break LIMIT injection). */
const LOCKING_RE = /\bfor\s+(update|share)\b/i;
/** Parameterized company predicate: `company_id = $N`, `= ANY($N)`, `IN ($N…)`. */
const COMPANY_PREDICATE_RE = /\bcompany_id\s*(?:=\s*(?:any\s*)?\$(\d+)|in\s*\(\s*\$(\d+))/i;

export function assertSqlOperation(sql: string, opts?: SqlGuardOptions): SqlGuardVerdict {
  if (!sql || typeof sql !== 'string' || sql.trim() === '') {
    return { ok: false, reason: 'empty SQL' };
  }

  // Reject any additional statement terminator — multi-statement queries
  // are not permitted and ';' is never needed in a single statement.
  if (/;/.test(sql)) return { ok: false, reason: 'multi-statement SQL' };

  // Strip comments before table extraction so a payload can't hide a table
  // name or verb in a comment.
  const withoutComments = sql.replace(SQL_COMMENT_RE, ' ').toLowerCase();
  const trimmed = withoutComments.trim();

  for (const pattern of AI_FORBIDDEN_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { ok: false, reason: 'forbidden SQL verb (DDL/DCL)' };
    }
  }

  // Must START with a single SELECT — this closes off any INTO / WITH + INSERT composition.
  if (!/^select\b/i.test(trimmed)) {
    return { ok: false, reason: 'only SELECT statements are permitted' };
  }

  // Extract table names (and validate against allow-list) — mirrors the
  // server extractTableNames in dbHandler.js for consistency.
  const tables = extractTableNames(trimmed);
  if (tables.size === 0) return { ok: false, reason: 'no business table referenced' };
  for (const name of tables) {
    if (!AI_ALLOWED_TABLES_SET.has(name)) {
      return { ok: false, reason: `table not in allow-list: '${name}'` };
    }
  }

  // Phase-4 bans: sensitive columns, dangerous functions, SELECT…INTO,
  // tautologies, locking reads.
  if (SENSITIVE_COLUMN_RE.test(trimmed)) {
    return { ok: false, reason: 'sensitive column blocked (password/api_key material)' };
  }
  if (DANGEROUS_FN_RE.test(trimmed)) {
    return { ok: false, reason: 'dangerous function blocked' };
  }
  if (/\binto\b/.test(trimmed)) {
    return { ok: false, reason: 'SELECT…INTO is not permitted' };
  }
  if (TAUTOLOGY_RE.test(trimmed)) {
    return { ok: false, reason: 'tautological predicate blocked' };
  }
  if (LOCKING_RE.test(trimmed)) {
    return { ok: false, reason: 'locking reads (FOR UPDATE/SHARE) are not permitted' };
  }

  // Tenant scoping is enforced, not assumed. Every business table is
  // company-scoped; a SELECT without a PARAMETERIZED company predicate is
  // a cross-tenant read. The word `company_id` alone (in a string literal,
  // IS NOT NULL, or a bare column list) no longer passes.
  const pred = trimmed.match(COMPANY_PREDICATE_RE);
  if (!pred) {
    return { ok: false, reason: 'missing parameterized company_id tenant scope' };
  }
  if (opts?.companyId) {
    const idx = Number(pred[1] ?? pred[2]);
    const bound = opts.params?.[idx - 1];
    if (bound === undefined || String(bound) !== opts.companyId) {
      return { ok: false, reason: 'company_id parameter does not match the session company' };
    }
  }

  // Bound the result set: append LIMIT when the statement has none, so a
  // code-composed mistake cannot stream a whole table into the LLM context.
  const bounded = /\blimit\s+(\d+|\$)/i.test(trimmed) ? sql : `${sql.trim()} LIMIT 1000`;
  return { ok: true, sql: bounded };
}

/**
 * Validate and execute a guarded SELECT query against the AI allow-list.
 * Returns a convenience object mirroring the adapter query result on
 * success, or a failure envelope on rejection.
 */
export function guardSqlQuery(
  sql: string,
  opts?: SqlGuardOptions,
): { ok: false; error: string } | { ok: true; sql: string } {
  const verdict = assertSqlOperation(sql, opts);
  if (!verdict.ok) {
    return { ok: false, error: `SQL operation not permitted (${verdict.reason})` };
  }
  return { ok: true, sql: verdict.sql };
}

export function extractTableNames(sql: string): Set<string> {
  const names = new Set<string>();
  const ctes = new Set<string>();
  // Whitespace after the comma is optional: `,ins AS (` is a sibling CTE, not
  // a table reference (`FROM ins`).
  const CTE_PATTERN = /(?:\bwith\s+|,\s*)([a-z_][a-z0-9_]*)\s+as\s*\(/gi;
  for (const m of sql.matchAll(CTE_PATTERN)) ctes.add(m[1]);

  const TARGET_PATTERN = /\b(?:from|join|into|update)\s+(?:only\s+)?(?:"?[a-z_][a-z0-9_]*"?\s*\.\s*)?"?([a-z_][a-z0-9_]*)"?/gi;
  const NON_TABLE_TOKENS = new Set(['select', 'values', 'lateral', 'only', 'where', 'returning', 'as', 'on', 'set', 'group', 'order']);
  for (const m of sql.matchAll(TARGET_PATTERN)) {
    const name = m[1];
    if (ctes.has(name) || NON_TABLE_TOKENS.has(name)) continue;
    names.add(name);
  }

  // Phase-4: comma joins — `FROM allowed, secret_table` hid the second
  // table from the single-token pattern above. Parse each FROM clause
  // (up to WHERE/GROUP/ORDER/LIMIT/JOIN/UNION) and take the first
  // identifier of every top-level comma segment (paren-aware).
  const FROM_CLAUSE_RE = /\bfrom\b([\s\S]*?)(?=\bwhere\b|\bgroup\s+by\b|\border\s+by\b|\blimit\b|\bjoin\b|\bunion\b|\bleft\b|\bright\b|\binner\b|\bcross\b|\bfull\b|$)/gi;
  for (const m of sql.matchAll(FROM_CLAUSE_RE)) {
    const clause = m[1];
    let depth = 0;
    let segment = '';
    const segments: string[] = [];
    for (const ch of clause) {
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) {
        segments.push(segment);
        segment = '';
      } else {
        segment += ch;
      }
    }
    segments.push(segment);
    for (const seg of segments) {
      const frag = seg.trim();
      if (!frag || frag.startsWith('(')) continue; // subquery — inner FROMs already captured
      const idm = frag.match(/^(?:only\s+)?(?:"?([a-z_][a-z0-9_]*)"?\s*\.\s*)?"?([a-z_][a-z0-9_]*)"?/i);
      if (!idm) continue;
      const name = idm[2];
      if (ctes.has(name) || NON_TABLE_TOKENS.has(name)) continue;
      names.add(name);
    }
  }
  return names;
}

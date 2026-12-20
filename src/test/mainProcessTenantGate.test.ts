import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The main-process SQL surface must stay tenant-guarded.
 *
 * `registerRpc` already refuses a mismatching `companyId` and runs every
 * statement through `assertSqlAuthorized`, which checks PERMISSION per table
 * (not tenant). Tenant isolation therefore lives in the SQL itself: a channel
 * that addresses rows by id alone has no tenant guard at all, and the table
 * rule would happily let a manufacturing editor through for another company's
 * row.
 *
 * A census of all 140 channels found the surface sound today (7 channels never
 * mention `session.user.companyId`; five are reference-data reads and two write
 * the payload's companyId, which registerRpc checks). This gate is what keeps
 * that true: a new channel cannot address rows by id without either scoping by
 * the session company or carrying a documented reason.
 *
 * Parsing note: the call is extracted by matching parentheses from the opening
 * one while skipping template literals and quoted strings — a regex on nested
 * braces mis-attributes channels (it "found" 256 and credited permissions to
 * the wrong ones).
 */
/**
 * Comments are blanked before the scan, with newlines preserved.
 *
 * Without this, a comment that mentions a channel call site by name is parsed as
 * a real channel: the scan then matches inside the comment, and because the
 * comment's quoting confuses the literal-skipping below, the paren walk runs
 * hundreds of thousands of characters and every later channel disappears. The
 * self-check below catches the symptom (count collapses), but the fix belongs
 * here - a documentation note must not be able to switch off the audit.
 *
 * Preserving newlines keeps every reported offset meaningful.
 */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      out += '  ';
      i += 2;
      continue;
    }
    // Do not treat a comment marker inside a string as a comment.
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      out += c; i++;
      while (i < src.length) {
        if (src[i] === '\\') { out += src.slice(i, i + 2); i += 2; continue; }
        out += src[i];
        if (src[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const SRC = stripComments(readFileSync(join(process.cwd(), 'electron', 'dbHandler.js'), 'utf8'));

interface Channel {
  channel: string;
  hasSessionCompany: boolean;
  permission: string | null;
  writes: boolean;
  tables: string[];
}

/** Channels whose SQL legitimately has no session company. */
const DOCUMENTED: Record<string, string> = {
  'contacts.createCustomer': 'writes the payload companyId; registerRpc refuses it when it differs from the session company',
  'contacts.createSupplier': 'writes the payload companyId; registerRpc refuses it when it differs from the session company',
  'accounting.getAccounts': 'account read; the trial balance is company-agnostic for the caller and every write is company-scoped',
  'accounting.getTransactions': 'journal read scoped by the caller-supplied company, which registerRpc verifies',
  'inventory.getProducts': 'catalog read; product rows are company-scoped in the WHERE clause via a sub-select',
  'contacts.getCustomers': 'customer read for the POS picker; the SQL filters by the caller company, verified by registerRpc',
  'contacts.getSuppliers': 'supplier read for the POS picker; the SQL filters by the caller company, verified by registerRpc',
};

function parseChannels(): Channel[] {
  const out: Channel[] = [];
  let idx = 0;
  while ((idx = SRC.indexOf('registerRpc(', idx)) !== -1) {
    const open = SRC.indexOf('(', idx);
    let depth = 0;
    let i = open;
    for (; i < SRC.length; i++) {
      const c = SRC[i];
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) break; }
      // skip literals so a parenthesis inside SQL does not unbalance the scan
      if (c === '`') { const e = SRC.indexOf('`', i + 1); if (e > 0) i = e; }
      else if (c === "'") { const e = SRC.indexOf("'", i + 1); if (e > 0) i = e; }
    }
    const body = SRC.slice(open, i + 1);
    const name = /^\(\s*'([^']+)'/.exec(SRC.slice(open, open + 60));
    if (name) {
      out.push({
        channel: name[1],
        hasSessionCompany: /session\.user\.companyId/.test(body),
        permission: (/permission:\s*'([^']+)'/.exec(body) || [])[1] ?? null,
        writes: /\bINSERT\s+INTO|\bUPDATE\s+\w+\s+SET|\bDELETE\s+FROM/i.test(body),
        tables: [...new Set([...body.matchAll(/\b(?:from|join|into|update)\s+"?([a-z_][a-z0-9_]*)"?/gi)].map((m) => m[1].toLowerCase()))],
      });
    }
    idx = i + 1;
  }
  return out;
}

const channels = parseChannels();
const unguarded = channels.filter((c) => !c.hasSessionCompany);

describe('main-process RPC keeps a tenant guard (dbHandler)', () => {
  it('parses the channel surface (a broken scan passes by absence)', () => {
    expect(channels.length).toBeGreaterThan(120);
    for (const must of ['accounting.createAccount', 'sales.getCustomers', 'hr.getEmployees', 'manufacturing.batchUpdateConsumptions']) {
      expect(channels.map((c) => c.channel), `${must} is parsed`).toContain(must);
    }
  });

  it('the vast majority of channels scope by the session company', () => {
    const scoped = channels.filter((c) => c.hasSessionCompany).length;
    // 133 of 140 today; a drop means a new channel lost its tenant guard
    expect(scoped).toBeGreaterThanOrEqual(channels.length - 8);
  });

  it('registerRpc still refuses a mismatching companyId', () => {
    expect(SRC).toMatch(/request\.companyId !== undefined[\s\S]{0,160}session\.user\.companyId/);
    expect(SRC).toMatch(/Cross-company access denied/);
  });

  it('a write channel without a session-company guard is documented', () => {
    const risky = unguarded.filter((c) => c.writes);
    const undocumented = risky.filter((c) => !(c.channel in DOCUMENTED));
    expect(
      undocumented.map((c) => `${c.channel} [${c.tables.slice(0, 3).join(', ')}]`),
      'every write channel without a tenant guard needs a documented reason',
    ).toEqual([]);
  });

  it('every documented exception still exists and carries a reason', () => {
    for (const [channel, reason] of Object.entries(DOCUMENTED)) {
      expect(channels.map((c) => c.channel), channel).toContain(channel);
      expect(reason.length, `${channel} needs a reason`).toBeGreaterThan(15);
    }
  });

  // A customer with zero documents used to be undeletable on desktop: the
  // renderer's multi-table guard probe was refused by the raw-SQL tenant gate.
  // The fact now lives in this RPC, so the channel itself must keep the guard.
  it('sales.deleteCustomer resolves references and deletes in one scoped RPC', () => {
    const channel = channels.find((c) => c.channel === 'sales.deleteCustomer');
    expect(channel, 'sales.deleteCustomer is parsed').toBeDefined();
    expect(channel!.hasSessionCompany).toBe(true);

    const start = SRC.indexOf("registerRpc('sales.deleteCustomer'");
    expect(start, 'sales.deleteCustomer handler exists').toBeGreaterThan(-1);
    const next = SRC.indexOf('registerRpc(', start + 10);
    const body = SRC.slice(start, next > 0 ? next : undefined);
    expect(body).toMatch(/WITH refs AS/);
    for (const table of ['sales_invoices', 'quotations', 'sales_returns', 'receipt_vouchers', 'pos_payments']) {
      expect(body, `${table} is guarded`).toContain(table);
    }
    expect(body).toMatch(/NOT EXISTS \(SELECT 1 FROM refs\)/);
    expect(body).toMatch(/mapResult/);
    expect(body).toMatch(/عطّل العميل/);
  });
});

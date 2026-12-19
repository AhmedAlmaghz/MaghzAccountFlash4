import { describe, it, expect } from 'vitest';
import { webcrypto } from 'node:crypto';

// jsdom ships without crypto.subtle — provide Node's WebCrypto so the
// checksum/encryption paths exercise the real algorithms.
if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

import {
  BACKUP_MAGIC,
  BackupError,
  base64Decode,
  base64Encode,
  composeRestoreBatch,
  decodeBackup,
  deleteForScope,
  encodeBackup,
  selectForScope,
  sha256Hex,
} from './backupEngine';

const SAMPLE = {
  customers: [
    { id: 'c1', company_id: 'co1', name: 'عميل', balance: '100.50', meta: { vip: true } },
    { id: 'c2', company_id: 'co1', name: 'عميل 2', balance: null, extra: undefined },
  ],
  sales_invoices: [],
};

describe('base64 + sha256 helpers', () => {
  it('round-trips binary data through base64', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255, 13, 10]);
    expect(base64Decode(base64Encode(bytes))).toEqual(bytes);
  });

  it('produces stable 64-char hex digests', async () => {
    const a = await sha256Hex(new TextEncoder().encode('hello'));
    const b = await sha256Hex(new TextEncoder().encode('hello'));
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('encode/decode round-trip (plain)', () => {
  it('preserves tables and reports row counts', async () => {
    const text = await encodeBackup(SAMPLE, { companyId: 'co1', companyName: 'شركتي' });
    const { manifest, tables } = await decodeBackup(text);
    expect(manifest.companyId).toBe('co1');
    expect(manifest.encrypted).toBe(false);
    expect(manifest.tables.customers.rows).toBe(2);
    expect(manifest.totalRows).toBe(2);
    expect(tables.customers[0].name).toBe('عميل');
  });

  it('strips password hashes without encryption and records it', async () => {
    const text = await encodeBackup(
      { users: [{ id: 'u1', username: 'admin', password_hash: 'pbkdf2:secret' }] },
      { companyId: 'co1', companyName: 'x' },
    );
    const { manifest, tables } = await decodeBackup(text);
    expect(manifest.secretsStripped).toContain('users.password_hash');
    expect(tables.users[0]).not.toHaveProperty('password_hash');
  });

  // PBKDF2-210k × encode+decode is CPU-heavy — generous timeout so loaded
  // CI workers don't flake (unit correctness is unaffected).
  it('keeps secrets when encrypted', { timeout: 30000 }, async () => {
    const text = await encodeBackup(
      { users: [{ id: 'u1', username: 'admin', password_hash: 'pbkdf2:secret' }] },
      { companyId: 'co1', companyName: 'x', password: 'LongPassword123' },
    );
    const { manifest, tables } = await decodeBackup(text, 'LongPassword123');
    expect(manifest.encrypted).toBe(true);
    expect(manifest.secretsStripped).toEqual([]);
    expect(tables.users[0].password_hash).toBe('pbkdf2:secret');
  });
});

describe('decodeBackup verification', () => {
  it('rejects non-backup files', async () => {
    await expect(decodeBackup('{"hello":1}')).rejects.toMatchObject({ code: 'INVALID_FILE' });
    await expect(decodeBackup('not json')).rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it('rejects tampered payloads via checksum', async () => {
    const text = await encodeBackup(SAMPLE, { companyId: 'co1', companyName: 'x' });
    const env = JSON.parse(text);
    env.payload = env.payload.slice(0, -4) + 'AAAA';
    await expect(decodeBackup(JSON.stringify(env))).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
  });

  it('requires a password for encrypted backups and rejects wrong ones', { timeout: 30000 }, async () => {
    const text = await encodeBackup(SAMPLE, { companyId: 'co1', companyName: 'x', password: 'RightPassword99' });
    await expect(decodeBackup(text)).rejects.toMatchObject({ code: 'PASSWORD_REQUIRED' });
    await expect(decodeBackup(text, 'WrongPassword99')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
  });

  it('rejects future format versions', async () => {
    const text = await encodeBackup(SAMPLE, { companyId: 'co1', companyName: 'x' });
    const env = JSON.parse(text);
    env.formatVersion = 999;
    env.magic = BACKUP_MAGIC;
    await expect(decodeBackup(JSON.stringify(env))).rejects.toMatchObject({ code: 'UNSUPPORTED_VERSION' });
  });

  it('BackupError carries machine-readable codes', () => {
    expect(new BackupError('INVALID_FILE', 'x').code).toBe('INVALID_FILE');
  });
});

describe('SQL composers (whitelisted identifiers, parameterized values)', () => {
  it('selectForScope covers all three scopes', () => {
    expect(selectForScope({ table: 'customers', scope: { type: 'company' } }).sql).toContain('WHERE company_id = $1');
    expect(selectForScope({ table: 'companies', scope: { type: 'single', idColumn: 'id' } }).sql).toContain(
      'WHERE id = $1',
    );
    expect(
      selectForScope({ table: 'sales_invoice_lines', scope: { type: 'children', parent: 'sales_invoices', fk: 'invoice_id' } })
        .sql,
    ).toContain('JOIN sales_invoices');
  });

  it('deleteForScope scopes children through the parent', () => {
    const { sql } = deleteForScope({
      table: 'sales_invoice_lines',
      scope: { type: 'children', parent: 'sales_invoices', fk: 'invoice_id' },
    });
    expect(sql).toMatch(/DELETE FROM sales_invoice_lines WHERE invoice_id IN \(SELECT id FROM sales_invoices WHERE company_id = \$1\)/);
  });

  it('composeRestoreBatch deletes before inserting and params stay aligned', () => {
    const { statements, warnings } = composeRestoreBatch('co1', SAMPLE);
    expect(warnings).toEqual([]);
    const deletes = statements.filter((s) => s.sql.startsWith('DELETE'));
    const inserts = statements.filter((s) => s.sql.startsWith('INSERT'));
    expect(deletes.length).toBeGreaterThan(0);
    expect(inserts.length).toBe(1);
    // every DELETE precedes its table INSERT
    for (const ins of inserts) {
      const table = ins.sql.match(/INSERT INTO (\w+)/)?.[1] ?? '';
      const delIdx = statements.findIndex((s) => s.sql === `DELETE FROM ${table} WHERE company_id = $1`);
      const insIdx = statements.indexOf(ins);
      expect(delIdx).toBeGreaterThanOrEqual(0);
      expect(delIdx).toBeLessThan(insIdx);
    }
    const insert = inserts[0];
    const placeholderCount = (insert.sql.match(/\$\d+/g) ?? []).length;
    expect(placeholderCount).toBe(insert.params.length);
    // objects serialized, undefined → null
    expect(insert.params).toContain('{"vip":true}');
    expect(insert.params).toContain(null);
  });

  it('composeRestoreBatch skips unknown tables with warnings', () => {
    const { statements, warnings } = composeRestoreBatch('co1', { banks: [{ id: 'b1' }] });
    expect(statements).toEqual([]);
    expect(warnings).toEqual(['banks: unknown table, skipped']);
  });

  it('never emits user INSERT/DELETE statements (identity data stays in the target)', () => {
    const { statements, warnings } = composeRestoreBatch(
      'co1',
      { users: [{ id: 'u1', username: 'admin', password_hash: 'x' }], customers: SAMPLE.customers },
      { knownUserIds: new Set(['u1']), fallbackUserId: 'admin2' },
    );
    expect(statements.some((s) => /INSERT INTO users\b/.test(s.sql))).toBe(false);
    expect(statements.some((s) => /DELETE FROM users\b/.test(s.sql))).toBe(false);
    expect(warnings.some((w) => w.startsWith('users:'))).toBe(true);
  });

  it('upserts the company row instead of deleting it (users CASCADE protection)', () => {
    const tables = { companies: [{ id: 'co1', name: 'شركة', created_by: 'u1' }] };
    const { statements } = composeRestoreBatch('co1', tables, {
      knownUserIds: new Set(['u1']),
      fallbackUserId: 'restorer',
    });
    const companyInserts = statements.filter((s) => /INSERT INTO companies\b/.test(s.sql));
    expect(companyInserts.length).toBe(1);
    expect(companyInserts[0].sql).toContain('ON CONFLICT (id) DO UPDATE SET');
    expect(statements.some((s) => /DELETE FROM companies\b/.test(s.sql))).toBe(false);
  });

  it('resolves user references against the target users and re-attributes dangling ones', () => {
    const tables = {
      currencies: [
        { id: 'cur1', company_id: 'co1', code: 'YER', created_by: 'known-user' },
        { id: 'cur2', company_id: 'co1', code: 'USD', created_by: 'deleted-user' },
      ],
    };
    const { statements } = composeRestoreBatch('co1', tables, {
      knownUserIds: new Set(['known-user']),
      fallbackUserId: 'restorer',
    });
    const insert = statements.find((s) => /INSERT INTO currencies\b/.test(s.sql));
    expect(insert).toBeDefined();
    // known id kept verbatim; dangling id re-attributed to the restorer
    expect(insert!.params).toContain('known-user');
    expect(insert!.params).toContain('restorer');
    expect(insert!.params).not.toContain('deleted-user');
  });

  // Regression (2026-12-13): restoring a backup whose ai_usage_log rows
  // referenced a user absent from the target died with
  // `ai_usage_log_user_id_fkey` — user_id was the one users-FK column
  // missing from USER_REF_COLUMNS.
  it('re-attributes ai_usage_log.user_id like every other user reference', () => {
    const tables = {
      ai_usage_log: [
        { id: 'log1', company_id: 'co1', user_id: 'known-user', total_tokens: 10 },
        { id: 'log2', company_id: 'co1', user_id: 'ghost-from-backup', total_tokens: 20 },
      ],
    };
    const { statements } = composeRestoreBatch('co1', tables, {
      knownUserIds: new Set(['known-user']),
      fallbackUserId: 'restorer',
    });
    const insert = statements.find((s) => /INSERT INTO ai_usage_log\b/.test(s.sql));
    expect(insert).toBeDefined();
    expect(insert!.params).toContain('known-user');
    expect(insert!.params).toContain('restorer');
    expect(insert!.params).not.toContain('ghost-from-backup');
  });

  it('wipes every planned table even when absent from the payload (old backups)', () => {
    // A pre-POS backup lacks pos_payments/pos_shifts — restore must still
    // delete them so stale RESTRICT-referenced rows cannot block the DELETE
    // of sales_invoices.
    const { statements } = composeRestoreBatch('co1', { customers: SAMPLE.customers });
    const deleteTables = statements
      .filter((s) => s.sql.startsWith('DELETE'))
      .map((s) => s.sql.match(/DELETE FROM (\w+)/)?.[1]);
    expect(deleteTables).toContain('pos_payments');
    expect(deleteTables).toContain('pos_shifts');
    expect(deleteTables).toContain('receipt_vouchers');
    expect(deleteTables).not.toContain('users');
    expect(deleteTables).not.toContain('companies');
  });

  it('refuses to wipe anything for a payload with no planned tables', () => {
    const { statements } = composeRestoreBatch('co1', { not_a_table: [{ x: 1 }] });
    expect(statements).toEqual([]);
  });

  it('remapCompanyId rewrites company_id to the target company and preserves the target company row', () => {
    // Backup taken by company "coA", restored into company "coB".
    const tables = {
      companies: [{ id: 'coA', name: 'شركة المصدر', currency: 'USD' }],
      customers: [{ id: 'c1', company_id: 'coA', name: 'عميل' }],
    };
    const { statements, warnings } = composeRestoreBatch('coB', tables, { remapCompanyId: 'coB' });

    // The source company row is never imported (the target's profile stays).
    expect(statements.some((s) => /INSERT INTO companies\b/.test(s.sql))).toBe(false);
    expect(warnings.some((w) => w.startsWith('companies:'))).toBe(true);

    // Every other row lands in the TARGET company.
    const insert = statements.find((s) => /INSERT INTO customers\b/.test(s.sql));
    expect(insert).toBeDefined();
    const cidIdx = insert!.sql.match(/INSERT INTO customers \(([^)]+)\)/)?.[1]?.split(',').map((c) => c.trim()).indexOf('company_id');
    expect(cidIdx).toBeGreaterThanOrEqual(0);
    expect(insert!.params[cidIdx!]).toBe('coB');
  });

  it('remapCompanyId adds company_id to rows that omit it (deletes still scope the target)', () => {
    // Legacy row shape without an explicit company_id — the remap must still
    // fill it in, otherwise the row is invisible to every company-scoped read.
    const tables = { customers: [{ id: 'c9', name: 'عميل قديم' }] };
    const { statements } = composeRestoreBatch('coB', tables, { remapCompanyId: 'coB' });
    const insert = statements.find((s) => /INSERT INTO customers\b/.test(s.sql));
    expect(insert).toBeDefined();
    expect(insert!.sql).toContain('company_id');
    expect(insert!.params).toContain('coB');
  });

  it('remapCompanyId never injects company_id into child tables (they have no such column)', () => {
    // Regression: injecting company_id into every table under remap made
    // cross-company restores die with 42703 on the first detail table
    // (product_product_categories / *_lines), shown as "database is old —
    // column missing". Child rows are scoped through their parent FK.
    const tables = {
      sales_invoices: [{ id: 'inv1', company_id: 'coA', invoice_number: 'INV-1' }],
      sales_invoice_lines: [{ id: 'l1', invoice_id: 'inv1', product_id: 'p1', quantity: '1' }],
    };
    const { statements } = composeRestoreBatch('coB', tables, { remapCompanyId: 'coB' });
    const lineInsert = statements.find((s) => /INSERT INTO sales_invoice_lines\b/.test(s.sql));
    expect(lineInsert).toBeDefined();
    expect(lineInsert!.sql).not.toContain('company_id');
    // The parent row is still remapped to the target company.
    const invInsert = statements.find((s) => /INSERT INTO sales_invoices\b/.test(s.sql));
    expect(invInsert).toBeDefined();
    expect(invInsert!.params).toContain('coB');
  });

  it('skips backup columns the target schema does not have (newer backup → older DB)', () => {
    // A backup taken by a newer app version carries columns the target table
    // does not have yet. Restore must drop them with a warning instead of
    // failing the whole transaction with 42703.
    const tables = {
      customers: [{ id: 'c1', company_id: 'co1', name: 'عميل', future_column: 'x' }],
    };
    const targetColumns = {
      customers: new Set(['id', 'company_id', 'name']),
    };
    const { statements, warnings } = composeRestoreBatch('co1', tables, { targetColumns });
    const insert = statements.find((s) => /INSERT INTO customers\b/.test(s.sql));
    expect(insert).toBeDefined();
    expect(insert!.sql).not.toContain('future_column');
    expect(insert!.sql).toContain('name');
    expect(warnings).toContain('customers: skipped columns missing in target schema: future_column');
  });

  it('re-attributes saved_analytics_queries.owner_user_id like every other user reference', () => {
    const tables = {
      saved_analytics_queries: [
        { id: 'q1', company_id: 'co1', owner_user_id: 'ghost-from-backup', name: 'تقرير', view_name: 'v_sales', spec: {} },
      ],
    };
    const { statements } = composeRestoreBatch('co1', tables, {
      knownUserIds: new Set(['known-user']),
      fallbackUserId: 'restorer',
    });
    const insert = statements.find((s) => /INSERT INTO saved_analytics_queries\b/.test(s.sql));
    expect(insert).toBeDefined();
    expect(insert!.params).toContain('restorer');
    expect(insert!.params).not.toContain('ghost-from-backup');
  });

  it('without remapCompanyId, rows keep their original company ids (same-company restore unchanged)', () => {
    const tables = { customers: [{ id: 'c1', company_id: 'co1', name: 'عميل' }] };
    const { statements } = composeRestoreBatch('co1', tables);
    const insert = statements.find((s) => /INSERT INTO customers\b/.test(s.sql));
    expect(insert).toBeDefined();
    expect(insert!.params).toContain('co1');
    expect(statements.some((s) => /INSERT INTO companies\b/.test(s.sql))).toBe(false);
  });
});

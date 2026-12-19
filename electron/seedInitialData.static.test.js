import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Phase-25 regression gate for the endless-seeding loop.
 *
 * Root cause (found 2026-12-10): commit 180facf4 deleted the equity-group
 * INSERT from seedInitialData but left an EMPTY query and the equityRes /
 * equityId references behind. Every fresh-database seed crashed with
 * "equityRes is not defined", rolled back (companies stayed 0, so the
 * already-seeded guard never fired), and the wizard looped forever.
 *
 * seedInitialData runs only inside Electron's main process (it needs the
 * app pool + safeStorage-adjacent helpers), so a full behavioral test is
 * not available under vitest. This static contract pins the invariants
 * the crash violated:
 *   1. No empty client.query(`...`) statements in dbHandler.js seed code.
 *   2. Every `<name>Res.rows` read is backed by a `<name>Res = await` decl.
 *   3. The equity group (code '3') is inserted and equityId feeds 31101/32.
 *   4. The seeded admin username is 'admin' (login matches username=$1).
 *   5. db:update-config with no URL/parts is a no-op (never repoints the
 *      pool to a synthesized empty database).
 *   6. Demo seeders skip lines when the header already existed.
 */
const src = readFileSync(join(process.cwd(), 'electron/dbHandler.js'), 'utf8');
const demoSrc = readFileSync(join(process.cwd(), 'electron/seedDemoData.js'), 'utf8');

function seedInitialDataBody() {
  const start = src.indexOf('export async function seedInitialData');
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf('\n}\n', start);
  return src.slice(start, end);
}

describe('seedInitialData static contract (Phase-25)', () => {
  const body = seedInitialDataBody();

  it('contains no empty query statements', () => {
    // client.query(`\n\s*`, ...) — the orphaned equity query shape.
    expect(body).not.toMatch(/client\.query\(`\s*`,/);
  });

  it('declares every <name>Res before reading <name>Res.rows', () => {
    const reads = new Set([...body.matchAll(/(\w+Res)\.rows/g)].map((m) => m[1]));
    for (const name of reads) {
      expect(body, `${name} must be declared before use`).toMatch(new RegExp(`const ${name} = await client\\.query`));
    }
  });

  it('inserts the equity group and wires equityId into 31101 and 32', () => {
    expect(body).toMatch(/INSERT INTO accounts[\s\S]*?'3', 'حقوق الملكية'/);
    expect(body).toMatch(/'31101'[\s\S]*?\[companyId, equityId\]/);
    expect(body).toMatch(/'32', 'الأرباح المبقاة[\s\S]*?\[companyId, equityId\]/);
  });

  it("seeds the admin with username 'admin' (login-compatible)", () => {
    expect(body).toMatch(/INSERT INTO users \(company_id, username,[\s\S]*?'admin', 'admin@maghz-erp\.com'/);
    expect(body).not.toMatch(/'مدير النظام', 'admin@maghz-erp\.com'/);
  });
});

describe('db:update-config repoint guard (Phase-25)', () => {
  it('returns unchanged when no URL and no parts are supplied', () => {
    expect(src).toContain('unchanged: true');
    expect(src).toContain('hasParts');
  });
});

describe('assertOnboardingAllowed recovery valve (Phase-25)', () => {
  it('allows onboarding when a company exists but has no users yet', () => {
    expect(src).toMatch(/SELECT 1 FROM users LIMIT 1/);
    expect(src).toMatch(/setup-locked/);
  });
});

describe('seedInitialData PG parameter-inference + tx-poison guards (Phase-26)', () => {
  const body = seedInitialDataBody();
  // Root causes proven live 2026-12-12 against local PostgreSQL (MaghzERP):
  //  1. INSERT...SELECT ... WHERE NOT EXISTS reusing a TEXT param ($2
  //     document_type, $3 cash-box code, $4 cost-center code, $2 function_key)
  //     in both the target list and the subquery makes PostgreSQL throw
  //     "inconsistent types deduced for parameter $N" — every fresh seed
  //     rolled back at the additionalDocSeqs loop, companies stayed 0.
  //  2. The activity_logs INSERT (table absent from every migration) sat in
  //     a bare try/catch: the failure aborted the transaction, and the
  //     following COMMIT silently became a ROLLBACK while seedInitialData
  //     still returned success — the wizard looped on an empty database.
  it('uses VALUES ... ON CONFLICT for the additional document sequences', () => {
    expect(body).toMatch(/INSERT INTO document_sequences[\s\S]{0,300}?VALUES \(\$1, \$2, \$3, '', \$4, \$5, 1, 6, FALSE, TRUE\) ON CONFLICT DO NOTHING/);
    expect(body).not.toMatch(/INSERT INTO document_sequences[\s\S]{0,400}?WHERE NOT EXISTS/);
  });

  it('uses VALUES ... ON CONFLICT for additional default accounts, cash boxes, cost centers', () => {
    expect(body).not.toMatch(/INSERT INTO default_accounts[\s\S]{0,300}?WHERE NOT EXISTS/);
    expect(body).not.toMatch(/INSERT INTO cash_boxes[\s\S]{0,300}?WHERE NOT EXISTS/);
    expect(body).not.toMatch(/INSERT INTO cost_centers[\s\S]{0,300}?WHERE NOT EXISTS/);
    expect(body).toContain('VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING');
    expect(body.match(/VALUES \(\$1, \$2, \$3, \$4, \$5, \$6\) ON CONFLICT DO NOTHING/g)?.length).toBe(3);
  });

  it('runs best-effort steps inside a SAVEPOINT so failures cannot poison COMMIT', () => {
    expect(body).toContain('SAVEPOINT sp_seed_soft');
    expect(body).toContain('ROLLBACK TO SAVEPOINT sp_seed_soft');
    expect(body).toMatch(/bestEffort\(`\s*INSERT INTO activity_logs/);
    expect(body).not.toMatch(/try \{ await client\.query\(`UPDATE products/);
    expect(body).not.toMatch(/catch \(logErr\)/);
  });
});

describe('wizard finish repoint guard (Phase-26)', () => {
  it('only calls updateConfig when a pasted URL is held in memory', () => {
    const wizard = readFileSync(join(process.cwd(), 'src/app/onboarding/OnboardingWizard.tsx'), 'utf8');
    expect(wizard).toMatch(/const hasUrl = !!dbConfig\.databaseUrl;\s*const updated = hasUrl/);
    expect(wizard).not.toContain('hasExplicitParts');
  });
});

describe('demo seeders skip duplicate lines (Phase-25)', () => {
  it('guards sales/purchase invoice lines behind the inserted header id', () => {
    expect(demoSrc).toMatch(/const invId = insRes\.rows\[0\]\?\.id;[\s\S]*?if \(invId\) \{[\s\S]*?INSERT INTO sales_invoice_lines/);
    expect(demoSrc).toMatch(/const piId = insRes\.rows\[0\]\?\.id;[\s\S]*?if \(piId\) \{[\s\S]*?INSERT INTO purchase_invoice_lines/);
    expect(demoSrc).toMatch(/const poId = insRes\.rows\[0\]\?\.id;[\s\S]*?if \(poId\) \{[\s\S]*?INSERT INTO purchase_order_lines/);
    expect(demoSrc).toMatch(/const qId = insRes\.rows\[0\]\?\.id;[\s\S]*?if \(qId\) \{[\s\S]*?INSERT INTO quotation_lines/);
  });
});

describe('seedInitialData role seeding type-inference guard (2026-12-19)', () => {
  const body = seedInitialDataBody();
  // Root cause proven live against local PostgreSQL: the operational-roles
  // loop used INSERT ... SELECT $1, $2, $3, $4, TRUE WHERE NOT EXISTS
  // (SELECT 1 FROM roles WHERE company_id = $1 AND name = $2). PostgreSQL
  // deduced conflicting types for $2 (varchar target column vs. the
  // subquery comparison) and threw "inconsistent types deduced for
  // parameter $2". The whole transaction rolled back while the migrations
  // had already created the tables — onboarding showed "tables created but
  // nothing seeded". VALUES ... ON CONFLICT DO NOTHING (explicit casts on
  // the admin row) removes the parameter reuse and stays idempotent under
  // the uq_roles_company_name expression index.
  it('seeds the admin role with VALUES + ON CONFLICT (no INSERT ... SELECT reuse)', () => {
    expect(body).toMatch(/INSERT INTO roles \(company_id, name, description, permissions, is_system\)\s+VALUES \(\$1::uuid, 'مدير النظام'[\s\S]{0,160}?ON CONFLICT DO NOTHING/);
    expect(body).not.toMatch(/INSERT INTO roles[\s\S]{0,200}?WHERE NOT EXISTS/);
  });

  it('seeds operational roles with VALUES + explicit casts + ON CONFLICT DO NOTHING', () => {
    expect(body).toMatch(/INSERT INTO roles \(company_id, name, description, permissions, is_system\)\s+VALUES \(\$1::uuid, \$2::varchar, \$3::varchar, \$4::text, TRUE\)\s+ON CONFLICT DO NOTHING/);
  });
});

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

describe('demo seeders skip duplicate lines (Phase-25)', () => {
  it('guards sales/purchase invoice lines behind the inserted header id', () => {
    expect(demoSrc).toMatch(/const invId = insRes\.rows\[0\]\?\.id;[\s\S]*?if \(invId\) \{[\s\S]*?INSERT INTO sales_invoice_lines/);
    expect(demoSrc).toMatch(/const piId = insRes\.rows\[0\]\?\.id;[\s\S]*?if \(piId\) \{[\s\S]*?INSERT INTO purchase_invoice_lines/);
    expect(demoSrc).toMatch(/const poId = insRes\.rows\[0\]\?\.id;[\s\S]*?if \(poId\) \{[\s\S]*?INSERT INTO purchase_order_lines/);
    expect(demoSrc).toMatch(/const qId = insRes\.rows\[0\]\?\.id;[\s\S]*?if \(qId\) \{[\s\S]*?INSERT INTO quotation_lines/);
  });
});

/**
 * Contract gate for the list-card aggregates (all filtered rows) vs the table
 * footer (visible page rows) feature.
 *
 * The live database proof lives in pageAggregates.live.test.ts (adapter SQL
 * executed on PGlite). This static gate covers the half a web test cannot
 * execute — the Electron typed-RPC SQL in electron/dbHandler.js — and pins
 * the wiring on the pages so a refactor cannot silently drop either side.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

interface RpcExpectation {
  channel: string;
  file: string;
  aggregates: string[];
}

const RPCS: RpcExpectation[] = [
  {
    channel: 'sales.getInvoicesPaginated',
    file: 'electron/dbHandler.js',
    aggregates: ['agg_total_amount', 'agg_paid_amount', 'agg_draft_count', 'agg_posted_count'],
  },
  {
    channel: 'sales.getCustomersPaginated',
    file: 'electron/dbHandler.js',
    aggregates: ['agg_active_count', 'agg_total_balance', 'agg_receivable_total', 'agg_credit_total'],
  },
  {
    channel: 'purchases.getInvoicesPaginated',
    file: 'electron/dbHandler.js',
    aggregates: ['agg_posted_total', 'agg_draft_count', 'agg_outstanding_amount'],
  },
  {
    channel: 'purchases.getSuppliersPaginated',
    file: 'electron/dbHandler.js',
    aggregates: ['agg_active_count', 'agg_total_balance', 'agg_payable_total', 'agg_credit_total'],
  },
  {
    channel: 'accounting.getReceiptVouchersPaginated',
    file: 'electron/dbHandler.js',
    aggregates: ['agg_posted_cash_amount', 'agg_posted_bank_amount', 'agg_draft_count', 'agg_posted_count'],
  },
  {
    channel: 'accounting.getPaymentVouchersPaginated',
    file: 'electron/dbHandler.js',
    aggregates: ['agg_posted_cash_amount', 'agg_posted_bank_amount', 'agg_draft_count', 'agg_posted_count'],
  },
];

function rpcBlock(source: string, channel: string): string {
  const start = source.indexOf(`registerRpc('${channel}'`);
  if (start < 0) throw new Error(`channel not found: ${channel}`);
  const next = source.indexOf('registerRpc(', start + 10);
  return source.slice(start, next < 0 ? undefined : next);
}

describe('typed-RPC paginated channels emit all-row aggregates', () => {
  for (const { channel, file, aggregates } of RPCS) {
    it(`${channel} exposes ${aggregates.join(', ')} on the count row`, () => {
      const block = rpcBlock(read(file), channel);
      // The outer SELECT must carry the count subquery's columns (c.*), or the
      // renderer never sees the agg_* values.
      expect(block).toContain('SELECT c.*, (pg.id IS NOT NULL) AS has_row, pg.*');
      for (const col of aggregates) {
        expect(block, `${channel} missing ${col}`).toMatch(new RegExp(`AS ${col}\\b`));
      }
    });
  }
});

describe('list pages read card aggregates from the server and show page totals under the table', () => {
  const PAGES = [
    'src/modules/sales/components/InvoicesPage.tsx',
    'src/modules/sales/components/CustomersPage.tsx',
    'src/modules/purchases/components/PurchaseInvoicesPage.tsx',
    'src/modules/purchases/components/SuppliersPage.tsx',
    'src/modules/accounting/components/ReceiptVouchersPage.tsx',
    'src/modules/accounting/components/PaymentVouchersPage.tsx',
  ];

  for (const page of PAGES) {
    it(`${page} uses aggregates for cards and footer for the visible page`, () => {
      const src = read(page);
      expect(src, 'cards must read server aggregates when present').toContain('hasAggregates(aggregates)');
      expect(src, 'table must render a page-totals footer').toMatch(/footer=\{\(rows\)/);
      expect(src, 'footer must be labelled with table.pageTotals').toContain("t('table.pageTotals')");
    });
  }
});

describe('page aggregates reach the pages through the hooks', () => {
  const HOOKS = [
    'src/modules/sales/hooks/useSales.ts',
    'src/modules/purchases/hooks/usePurchases.ts',
    'src/modules/accounting/hooks/useAccounting.ts',
  ];
  for (const hook of HOOKS) {
    it(`${hook} forwards aggregates from usePaginatedList`, () => {
      expect(read(hook)).toContain('aggregates: list.aggregates');
    });
  }
});

describe('customer/supplier balance legs ignore soft-deleted documents', () => {
  // Soft delete (0018) means a deleted posted voucher no longer affects the
  // ledger balance. Both the adapter SQL and the Electron RPCs must say so.
  const FILES = ['src/modules/sales/api.ts', 'src/modules/purchases/api.ts', 'electron/dbHandler.js'];
  for (const file of FILES) {
    it(`${file} filters deleted_at IS NULL on receipt/payment/return legs`, () => {
      const src = read(file);
      const legs = src
        .split('\n')
        .filter((line) => /(?:rv|pv|sr|pr)\.status = 'posted'.*\),0\)/.test(line));
      expect(legs.length, 'expected balance legs to exist').toBeGreaterThan(0);
      for (const line of legs) {
        expect(line, `missing deleted_at guard: ${line.trim().slice(0, 120)}`).toContain('deleted_at IS NULL');
      }
    });
  }
});

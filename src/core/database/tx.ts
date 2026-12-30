import { getDbAdapter } from '@/core/database/adapters';
import { toDateString } from '@/core/utils/mapPgRow';
import { localToday } from '@/core/utils/date';
import type { JournalEntryLine } from '@/core/utils/journalEntryGenerator';

/**
 * Transactional write helpers.
 *
 * Every multi-table business mutation MUST run inside a single database
 * transaction so that either all related records change together (accounts,
 * stock, documents) or none do. Both adapters implement this via real
 * BEGIN / COMMIT / ROLLBACK:
 *  - Electron: db:internal-transaction channel with per-statement guards.
 *  - PGlite (web/tests): local BEGIN/COMMIT/ROLLBACK.
 */

export interface TxStatement {
  sql: string;
  params?: unknown[];
}

export type TxResult = { success: true; results: unknown[] } | { success: false; error: string };

/** Execute all statements atomically; any failure rolls back everything. */
export async function runTransaction(queries: TxStatement[]): Promise<TxResult> {
  const adapter = await getDbAdapter();
  const result = await adapter.transaction(queries);
  if (!result.success) return { success: false, error: result.error || 'Transaction failed' };
  return { success: true, results: (result.results || []) as unknown[] };
}

export interface JournalEntryInput {
  reference: string;
  description: string;
  /** YYYY-MM-DD */
  date: string;
  totalAmount: number;
  entries: JournalEntryLine[];
  /** Typed source-document link (0021): e.g. 'sales_invoice' + invoice id. */
  sourceType?: string | null;
  sourceId?: string | null;
}

/**
 * Build the parameterized statement that inserts a transactions header +
 * its journal_entries lines using a single CTE (same shape the adapters
 * use internally). Include it as one statement inside runTransaction batches.
 *
 * The date passes through toDateString() as the FINAL guard: any caller
 * forwarding a raw pg DATE value (JS Date at UTC midnight) would otherwise
 * hit `invalid input syntax for type timestamp with time zone`.
 */
const PARTY_TYPES = ['customer', 'supplier', 'employee'] as const;

/** Normalize a line's party pair: both halves together or neither (0022 CHECK). */
export function normalizePartyLine(l: { partyType?: string | null; partyId?: string | null }): { partyType: string | null; partyId: string | null } {
  const t = typeof l.partyType === 'string' && (PARTY_TYPES as readonly string[]).includes(l.partyType) ? l.partyType : null;
  const id = t && typeof l.partyId === 'string' && l.partyId ? l.partyId : null;
  return { partyType: t, partyId: id };
}

export function buildJournalEntryStatement(companyId: string, entry: JournalEntryInput): TxStatement {
  const date = toDateString(entry.date) ?? localToday();
  const valueRows = entry.entries.map((_, idx) => {
    const base = 9 + idx * 6;
    return `((SELECT id FROM new_tx), $${base}::uuid, $${base + 1}::numeric, $${base + 2}::numeric, $${base + 3}, $6::uuid, $${base + 4}, $${base + 5}::uuid)`;
  }).join(', ');

  return {
    sql: `
      WITH new_tx AS (
        INSERT INTO transactions (company_id, date, reference, description, total_amount, status, source_type, source_id)
        VALUES ($1::uuid, $2::timestamptz, $3, $4, $5::numeric, 'posted', $7, $8::uuid)
        RETURNING id
      )
      INSERT INTO journal_entries (transaction_id, account_id, debit, credit, memo, company_id, party_type, party_id)
      VALUES ${valueRows}
    `,
    params: [
      companyId,
      date,
      entry.reference,
      entry.description,
      entry.totalAmount,
      companyId,
      entry.sourceType ?? null,
      entry.sourceId ?? null,
      ...entry.entries.flatMap((l) => {
        const party = normalizePartyLine(l);
        return [l.accountId, l.debit, l.credit, l.memo ?? null, party.partyType, party.partyId];
      }),
    ],
  };
}

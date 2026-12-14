/**
 * Last-party-price resolution — the price a customer last actually paid
 * (sales) or a supplier last actually charged (purchases) for a product.
 *
 * UX rule (2026-12-14): when a product is picked on a sale/purchase
 * document, the unit price auto-fills from THIS party's most recent
 * transacted price for that product; only a first-ever transaction
 * falls back to the product card's default price. Server truth in two
 * tiers: POSTED documents first (prices actually transacted at);
 * when the party has no posted history, the latest DRAFT is used —
 * drafts are the working papers teams price from day to day, and
 * excluding them made this feature look dead in every never-posted
 * flow (reported 2026-12-14). Cancelled documents never count.
 * Same-unit rows win within a tier; other rows convert across units
 * (base-quantity factors) and currencies (stored exchange rates).
 *
 * Transport: on Electron this rides typed RPCs (sales/purchases
 * .getLastPartyPrice, endpoint-gated like the customer/supplier
 * catalogs) because the raw-SQL channel's per-table rules reject the
 * cross-module JOINs for roles without unrelated view rights.
 */
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';

export type PartyKind = 'customer' | 'supplier';

export interface LastPriceRow {
  unitPrice: number;
  unitFactor: number;
  unitId: string | null;
  currencyCode: string | null;
  exchangeRate: number;
  date: string | null;
  docNumber: string | null;
  /** Tier-2 row (draft) — only used when no posted history exists. */
  isDraft?: boolean;
}

export interface LastPartyPrice {
  /** Unit price expressed in the CURRENT document's unit + currency. */
  unitPrice: number;
  date: string | null;
  docNumber: string | null;
  source: 'last-sale' | 'last-purchase';
  /** True when the winning row used a different unit (converted). */
  unitConverted: boolean;
}

export interface LastPartyPriceInput {
  companyId: string;
  kind: PartyKind;
  partyId: string;
  productId: string;
  /** Current line's unit (preferred match) + factor (conversion base). */
  unitId?: string | null;
  unitFactor?: number;
  /** Current document currency + rate (base-per-unit). Defaults: row's own. */
  currencyCode?: string | null;
  exchangeRate?: number;
}

export function roundMoney2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

/**
 * Convert one history row's unit price into the current line's unit +
 * currency. Prices convert through the BASE unit and BASE currency:
 *   per-base-unit (base ccy) = rowPrice × rowRate / rowFactor
 *   current unit price       = that × currentFactor / currentRate
 * Same-unit + same-currency rows pass through unchanged (rate cancels).
 */
export function convertLastPrice(
  row: LastPriceRow,
  target: { unitFactor?: number; exchangeRate?: number },
): number | null {
  const rowPrice = Number(row.unitPrice);
  const rowFactor = Number(row.unitFactor) > 0 ? Number(row.unitFactor) : 1;
  const rowRate = Number(row.exchangeRate) > 0 ? Number(row.exchangeRate) : 1;
  const targetFactor = Number(target.unitFactor) > 0 ? Number(target.unitFactor) : 1;
  const targetRate = Number(target.exchangeRate) > 0 ? Number(target.exchangeRate) : 1;
  if (!Number.isFinite(rowPrice) || rowPrice <= 0) return null;
  const converted = (rowPrice * rowRate * targetFactor) / (rowFactor * targetRate);
  return Number.isFinite(converted) && converted > 0 ? roundMoney2(converted) : null;
}

/**
 * Pick the winning history row: best tier first (posted beats draft),
 * then same-unit preference, then newest.
 */
export function pickLastPriceRow(rows: LastPriceRow[], unitId?: string | null): LastPriceRow | null {
  if (!rows.length) return null;
  const posted = rows.filter((r) => !r.isDraft);
  const pool = posted.length > 0 ? posted : rows;
  if (unitId) {
    const sameUnit = pool.find((r) => r.unitId === unitId);
    if (sameUnit) return sameUnit;
  }
  return pool[0];
}

const TIERED_ORDER = `CASE WHEN i.status = 'draft' THEN 1 ELSE 0 END, i.date DESC, i.created_at DESC`;

function lastPriceSql(kind: PartyKind): string {
  return kind === 'customer'
    ? `SELECT l.unit_price, l.unit_factor, l.unit_id, l.currency_code, l.exchange_rate,
              i.date::text AS doc_date, i.invoice_number AS doc_number,
              (i.status = 'draft') AS is_draft
       FROM sales_invoice_lines l
       JOIN sales_invoices i ON i.id = l.invoice_id
       WHERE i.company_id = $1 AND i.customer_id = $2 AND l.product_id = $3
         AND i.status <> 'cancelled'
       ORDER BY ${TIERED_ORDER}
       LIMIT 20`
    : `SELECT l.unit_price, l.unit_factor, l.unit_id, l.currency_code, l.exchange_rate,
              i.date::text AS doc_date, i.invoice_number AS doc_number,
              (i.status = 'draft') AS is_draft
       FROM purchase_invoice_lines l
       JOIN purchase_invoices i ON i.id = l.invoice_id
       WHERE i.company_id = $1 AND i.supplier_id = $2 AND l.product_id = $3
         AND i.status <> 'cancelled'
       ORDER BY ${TIERED_ORDER}
       LIMIT 20`;
}

function mapRows(rows: Array<Record<string, unknown>>): LastPriceRow[] {
  return rows.map((r) => ({
    unitPrice: Number(r.unit_price ?? r.unitPrice) || 0,
    unitFactor: Number(r.unit_factor ?? r.unitFactor) || 1,
    unitId: (r.unit_id ?? r.unitId) as string | null,
    currencyCode: (r.currency_code ?? r.currencyCode) as string | null,
    exchangeRate: Number(r.exchange_rate ?? r.exchangeRate) || 1,
    date: (r.doc_date ?? r.date) as string | null,
    docNumber: (r.doc_number ?? r.docNumber) as string | null,
    isDraft: r.is_draft === true || r.isDraft === true,
  }));
}

type RpcEnvelope = { success: boolean; rows?: Array<Record<string, unknown>>; error?: string };

/**
 * Electron path: typed RPCs authorized at the endpoint (any working
 * sales/purchase/POS right), avoiding the raw channel's per-table
 * demands on cross-module JOINs. Returns null when the bridge is
 * unavailable so the adapter path below still serves every other mode.
 */
async function fetchViaElectronRpc(input: LastPartyPriceInput): Promise<LastPriceRow[] | null> {
  try {
    if (typeof window === 'undefined' || typeof isElectronPg !== 'function' || !isElectronPg()) return null;
    const db = (window as unknown as { electronDB?: Record<string, Record<string, ((p: Record<string, unknown>) => Promise<RpcEnvelope>) | undefined> | undefined> }).electronDB;
    const surface = input.kind === 'customer' ? db?.sales : db?.purchases;
    const fn = surface?.getLastPartyPrice;
    if (!fn) return null;
    const payload = input.kind === 'customer'
      ? { customerId: input.partyId, productId: input.productId }
      : { supplierId: input.partyId, productId: input.productId };
    const res = await fn.call(surface, payload);
    if (!res?.success) return null;
    return mapRows(res.rows ?? []);
  } catch {
    return null;
  }
}

/**
 * Most recent transacted unit price of this product for this party,
 * expressed in the current line's unit/currency. Null when the party
 * never bought/sold this product (caller falls back to the product
 * card default). Never throws — pricing is a convenience, a failed
 * lookup must not break document entry.
 */
export async function getLastPartyPrice(input: LastPartyPriceInput): Promise<LastPartyPrice | null> {
  try {
    if (!input.companyId || !input.partyId || !input.productId) return null;
    let rows = await fetchViaElectronRpc(input);
    if (!rows) {
      const adapter = await getDbAdapter();
      const res = await adapter.query(lastPriceSql(input.kind), [
        input.companyId,
        input.partyId,
        input.productId,
      ]);
      if (!res.success || !res.rows?.length) return null;
      rows = mapRows(res.rows as Array<Record<string, unknown>>);
    }
    if (!rows.length) return null;
    const row = pickLastPriceRow(rows, input.unitId);
    if (!row) return null;
    const unitPrice = convertLastPrice(row, {
      unitFactor: input.unitFactor,
      exchangeRate: input.exchangeRate,
    });
    if (unitPrice === null) return null;
    return {
      unitPrice,
      date: row.date,
      docNumber: row.docNumber,
      source: input.kind === 'customer' ? 'last-sale' : 'last-purchase',
      unitConverted: !!(input.unitId && row.unitId && input.unitId !== row.unitId),
    };
  } catch {
    return null;
  }
}

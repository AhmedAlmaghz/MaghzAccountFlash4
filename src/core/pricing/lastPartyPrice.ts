/**
 * Last-party-price resolution — the price a customer last actually paid
 * (sales) or a supplier last actually charged (purchases) for a product.
 *
 * UX rule (2026-12-14): when a product is picked on a sale/purchase
 * document, the unit price auto-fills from THIS party's most recent
 * posted document awarded for that product; only a first-ever
 * transaction falls back to the product card's default price. The
 * lookup is server truth (real posted lines), converts across units
 * (via base-quantity factors) and currencies (via the functional/base
 * amounts both sides store), and prefers a same-unit history row.
 * Drafts and cancelled documents never count — they are not prices
 * anyone actually transacted at.
 */
import { getDbAdapter } from '@/core/database/adapters';

export type PartyKind = 'customer' | 'supplier';

export interface LastPriceRow {
  unitPrice: number;
  unitFactor: number;
  unitId: string | null;
  currencyCode: string | null;
  exchangeRate: number;
  date: string | null;
  docNumber: string | null;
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

/** Prefer the most recent row in the SAME unit; otherwise the newest row. */
export function pickLastPriceRow(rows: LastPriceRow[], unitId?: string | null): LastPriceRow | null {
  if (!rows.length) return null;
  if (unitId) {
    const sameUnit = rows.find((r) => r.unitId === unitId);
    if (sameUnit) return sameUnit;
  }
  return rows[0];
}

const POSTED_ONLY = `status IN ('posted', 'paid', 'partially_paid')`;

function lastPriceSql(kind: PartyKind): string {
  return kind === 'customer'
    ? `SELECT l.unit_price, l.unit_factor, l.unit_id, l.currency_code, l.exchange_rate,
              i.date::text AS doc_date, i.invoice_number AS doc_number
       FROM sales_invoice_lines l
       JOIN sales_invoices i ON i.id = l.invoice_id
       WHERE i.company_id = $1 AND i.customer_id = $2 AND l.product_id = $3
         AND i.${POSTED_ONLY}
       ORDER BY i.date DESC, i.created_at DESC
       LIMIT 20`
    : `SELECT l.unit_price, l.unit_factor, l.unit_id, l.currency_code, l.exchange_rate,
              i.date::text AS doc_date, i.invoice_number AS doc_number
       FROM purchase_invoice_lines l
       JOIN purchase_invoices i ON i.id = l.invoice_id
       WHERE i.company_id = $1 AND i.supplier_id = $2 AND l.product_id = $3
         AND i.${POSTED_ONLY}
       ORDER BY i.date DESC, i.created_at DESC
       LIMIT 20`;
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
    const adapter = await getDbAdapter();
    const res = await adapter.query(lastPriceSql(input.kind), [
      input.companyId,
      input.partyId,
      input.productId,
    ]);
    if (!res.success || !res.rows?.length) return null;
    const rows: LastPriceRow[] = (res.rows as Array<Record<string, unknown>>).map((r) => ({
      unitPrice: Number(r.unit_price ?? r.unitPrice) || 0,
      unitFactor: Number(r.unit_factor ?? r.unitFactor) || 1,
      unitId: (r.unit_id ?? r.unitId) as string | null,
      currencyCode: (r.currency_code ?? r.currencyCode) as string | null,
      exchangeRate: Number(r.exchange_rate ?? r.exchangeRate) || 1,
      date: (r.doc_date ?? r.date) as string | null,
      docNumber: (r.doc_number ?? r.docNumber) as string | null,
    }));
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

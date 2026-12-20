import { z } from 'zod';
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { runTransaction, buildJournalEntryStatement } from '@/core/database/tx';
import { validateInput, idCompanySchema, companyIdSchema, uuidSchema, createBomSchema, createWorkOrderSchema } from '@/core/utils/validation';
import { splitPagedRpcRows } from '@/core/utils/pagedRpc';
import { clampPageArgs, paginatedResult, type PaginatedQueryResult } from '@/core/utils/pagination';
import { safeUserId } from '@/core/utils/userIdValidator';
import { validateDeleteReason } from '@/core/utils/softDelete';
import { toDateString } from '@/core/utils/mapPgRow';
import { localToday } from '@/core/utils/date';
import type { BOM, BOMLine, WorkOrder, WorkOrderLine, ProductionCost } from './types';

const workOrderStatusSchema = z.enum(['planned', 'in_progress', 'completed', 'cancelled']);

// Typed RPC bridge for Manufacturing (Phase 4 slice 8). In Electron the
// renderer sends a structured payload and the main process derives
// `company_id` + audit `user_id` from the authenticated session. The
// fallback path (PGlite / e2e) still uses `adapter.query` with explicit
// `company_id = $N` filters.
type RpcEnvelope = { success: boolean; rows?: Record<string, unknown>[]; error?: string };

async function invokeMfgRpc(method: string, payload: Record<string, unknown> = {}): Promise<RpcEnvelope> {
  const mfg = (typeof window !== 'undefined' && window.electronDB?.manufacturing) as
    | Record<string, ((p: Record<string, unknown>) => Promise<RpcEnvelope>) | undefined>
    | undefined;
  const fn = mfg?.[method];
  if (!fn) return { success: false, error: 'RPC unavailable' };
  try {
    // `call(mfg, ...)` preserves the surface object as `this` so the e2e
    // shim handlers (which call `this._cid()`) resolve the company id.
    return await fn.call(mfg, payload);
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function mapBomRow(r: Record<string, unknown>, withLinesCount = false): BOM {
  const bom: BOM = {
    id: String(r.id),
    companyId: String(r.company_id),
    productId: String(r.product_id),
    productName: r.product_name ? String(r.product_name) : undefined,
    version: String(r.version),
    isActive: r.is_active === true || r.is_active === 'true',
    outputQuantity: r.output_quantity != null && r.output_quantity !== '' ? Number(r.output_quantity) : 1,
    totalCost: r.total_cost != null && r.total_cost !== '' ? Number(r.total_cost) : undefined,
    notes: r.notes ? String(r.notes) : undefined,
    createdBy: r.created_by ? String(r.created_by) : undefined,
    updatedBy: r.updated_by ? String(r.updated_by) : undefined,
    updatedAt: r.updated_at ? String(r.updated_at) : undefined,
  };
  if (withLinesCount) bom.linesCount = r.lines_count != null ? Number(r.lines_count) : 0;
  return bom;
}

function mapBomLineRow(r: Record<string, unknown>): BOMLine {
  return {
    id: String(r.id),
    bomId: String(r.bom_id),
    materialId: String(r.material_id),
    materialName: r.material_name ? String(r.material_name) : undefined,
    materialCode: r.material_code ? String(r.material_code) : undefined,
    materialUnit: r.material_unit ? String(r.material_unit) : undefined,
    quantity: Number(r.quantity) || 0,
    unitCost: r.unit_cost != null && r.unit_cost !== '' ? Number(r.unit_cost) : undefined,
    totalCost: r.total_cost != null && r.total_cost !== '' ? Number(r.total_cost) : undefined,
  };
}

function mapWorkOrderRow(r: Record<string, unknown>): WorkOrder {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    orderNumber: String(r.order_number),
    productId: String(r.product_id),
    productName: r.product_name ? String(r.product_name) : undefined,
    bomId: r.bom_id ? String(r.bom_id) : undefined,
    quantity: Number(r.quantity) || 0,
    producedQuantity: r.produced_quantity != null && r.produced_quantity !== '' ? Number(r.produced_quantity) : undefined,
    status: String(r.status) as WorkOrder['status'],
    // date columns come back as JS Date objects (UTC midnight) — String(Date)
    // yields the ugly locale form ("Sat Aug 29 2026 00:00:00 GMT+0300 ...").
    // toDateString() keeps them as strict YYYY-MM-DD for display + sorting.
    plannedStartDate: toDateString(r.planned_start_date) ?? undefined,
    plannedEndDate: toDateString(r.planned_end_date) ?? undefined,
    actualStartDate: toDateString(r.actual_start_date) ?? undefined,
    actualEndDate: toDateString(r.actual_end_date) ?? undefined,
    totalCost: r.total_cost != null && r.total_cost !== '' ? Number(r.total_cost) : undefined,
    outputWarehouseId: r.output_warehouse_id ? String(r.output_warehouse_id) : undefined,
    batchNumber: r.batch_number ? String(r.batch_number) : undefined,
    supervisorId: r.supervisor_id ? String(r.supervisor_id) : undefined,
    supervisorName: r.supervisor_name ? String(r.supervisor_name) : undefined,
    bomOutputQuantity: r.bom_output_quantity != null && r.bom_output_quantity !== '' ? Number(r.bom_output_quantity) : undefined,
    productionCosts: parseProductionCosts(r.production_costs),
    notes: r.notes ? String(r.notes) : undefined,
    createdBy: r.created_by ? String(r.created_by) : undefined,
    updatedBy: r.updated_by ? String(r.updated_by) : undefined,
    updatedAt: r.updated_at ? String(r.updated_at) : undefined,
    // Soft delete (0018).
    deletedAt: r.deleted_at ? String(r.deleted_at) : null,
    deletedBy: r.deleted_by ? String(r.deleted_by) : null,
    deletedReason: r.deleted_reason ? String(r.deleted_reason) : null,
  };
}

function mapWorkOrderLineRow(r: Record<string, unknown>): WorkOrderLine {
  return {
    id: String(r.id),
    workOrderId: String(r.work_order_id),
    materialId: String(r.material_id),
    materialName: r.material_name ? String(r.material_name) : undefined,
    plannedQuantity: Number(r.planned_quantity) || 0,
    actualQuantity: r.actual_quantity != null && r.actual_quantity !== '' ? Number(r.actual_quantity) : undefined,
    unitCost: Number(r.unit_cost) || 0,
    actualUnitCost: r.actual_unit_cost != null && r.actual_unit_cost !== '' ? Number(r.actual_unit_cost) : undefined,
  };
}

function parseJsonLines(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

const PRODUCTION_COST_CATEGORIES = ['labor', 'energy', 'packaging', 'other'] as const;

function parseProductionCosts(value: unknown): ProductionCost[] {
  const rows = parseJsonLines(value);
  const out: ProductionCost[] = [];
  for (const row of rows) {
    const category = String(row.category ?? '');
    if (!(PRODUCTION_COST_CATEGORIES as readonly string[]).includes(category)) continue;
    const amount = Number(row.amount) || 0;
    if (amount <= 0) continue;
    out.push({
      category: category as ProductionCost['category'],
      description: row.description ? String(row.description) : undefined,
      amount,
    });
  }
  return out;
}

/** GL account codes for each production-cost category (chart of accounts). */
const PRODUCTION_COST_ACCOUNT_CODES: Record<ProductionCost['category'], string> = {
  labor: '53101',
  energy: '53201',
  packaging: '53301',
  other: '53401',
};

async function findAccountByCodeLocal(companyId: string, code: string): Promise<string | null> {
  // Phase-75: typed read on desktop; failure degrades to null like the raw path.
  if (isElectronPg()) {
    const res = await invokeMfgRpc('getAccountByCode', { code });
    if (!res.success) return null;
    const id = res.rows?.[0]?.id;
    return id ? String(id) : null;
  }
  const adapter = await getDbAdapter();
  const res = await adapter.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2 LIMIT 1`,
    [companyId, code]
  );
  return res.rows?.[0]?.id ? String(res.rows[0].id) : null;
}

/**
 * Resolve the inventory GL account for a product:
 * product-type default → default_accounts(default_inventory) → code 11301.
 */
async function resolveInventoryAccountId(companyId: string, productId: string): Promise<string | null> {
  // Phase-75: product-type account then default→code UNION, both typed on desktop.
  if (isElectronPg()) {
    const ptRes = await invokeMfgRpc('getProductTypeInventoryAccount', { productId });
    const ptId = ptRes.success ? (ptRes.rows?.[0]?.default_inventory_account_id as string | null | undefined) : null;
    if (ptId) return String(ptId);
    const res = await invokeMfgRpc('resolveAccount', { functionKey: 'default_inventory', fallbackCode: '11301' });
    if (!res.success) return null;
    const id = res.rows?.[0]?.id;
    return id ? String(id) : null;
  }
  const adapter = await getDbAdapter();
  const ptRes = await adapter.query<{ default_inventory_account_id: string | null }>(
    `SELECT pt.default_inventory_account_id
       FROM products p
       LEFT JOIN product_types pt ON pt.id = p.product_type_id
      WHERE p.id = $1::uuid AND p.company_id = $2::uuid LIMIT 1`,
    [productId, companyId]
  );
  const daRes = ptRes.rows?.[0]?.default_inventory_account_id
    ? null
    : await adapter.query<{ account_id: string }>(
        `SELECT account_id FROM default_accounts WHERE company_id = $1 AND function_key = 'default_inventory'`,
        [companyId]
      );
  return String(ptRes.rows?.[0]?.default_inventory_account_id || daRes?.rows?.[0]?.account_id || '') || findAccountByCodeLocal(companyId, '11301');
}

/** WIP account code — raw-material value parked here between START and COMPLETE. */
const WIP_ACCOUNT_CODE = '11302';
/** Expense account for materials consumed by a CANCELLED work order (no return). */
const PRODUCTION_LOSS_ACCOUNT_CODE = '53501';

/**
 * Resolve the Work-in-Progress GL account:
 * default_accounts(default_wip) → code 11302.
 */
async function resolveWipAccountId(companyId: string): Promise<string | null> {
  // Phase-75: default→code UNION via typed RPC on desktop.
  if (isElectronPg()) {
    const res = await invokeMfgRpc('resolveAccount', { functionKey: 'default_wip', fallbackCode: WIP_ACCOUNT_CODE });
    if (!res.success) return null;
    const id = res.rows?.[0]?.id;
    return id ? String(id) : null;
  }
  const adapter = await getDbAdapter();
  const daRes = await adapter.query<{ account_id: string }>(
    `SELECT account_id FROM default_accounts WHERE company_id = $1 AND function_key = 'default_wip'`,
    [companyId]
  );
  if (daRes.rows?.[0]?.account_id) return String(daRes.rows[0].account_id);
  return findAccountByCodeLocal(companyId, WIP_ACCOUNT_CODE);
}

/** Resolve production-cost GL account via default_accounts, fallback to chart-of-accounts code. */
async function resolveProductionCostAccount(companyId: string, category: string): Promise<string | null> {
  // Phase-75: default→code UNION via typed RPC on desktop (unknown
  // category passes an empty code, matching nothing — as before).
  if (isElectronPg()) {
    const code = PRODUCTION_COST_ACCOUNT_CODES[category as keyof typeof PRODUCTION_COST_ACCOUNT_CODES] ?? '';
    const res = await invokeMfgRpc('resolveAccount', { functionKey: `default_production_${category}`, fallbackCode: code });
    if (!res.success) return null;
    const id = res.rows?.[0]?.id;
    return id ? String(id) : null;
  }
  const adapter = await getDbAdapter();
  const daRes = await adapter.query<{ account_id: string }>(
    `SELECT account_id FROM default_accounts WHERE company_id = $1 AND function_key = $2::text`,
    [companyId, `default_production_${category}` as string]
  );
  if (daRes.rows?.[0]?.account_id) return String(daRes.rows[0].account_id);
  const code = PRODUCTION_COST_ACCOUNT_CODES[category as keyof typeof PRODUCTION_COST_ACCOUNT_CODES];
  return code ? findAccountByCodeLocal(companyId, code) : null;
}

/** Resolve production-loss GL account via default_accounts, fallback to code 53501. */
async function resolveProductionLossAccount(companyId: string): Promise<string | null> {
  // Phase-75: default→code UNION via typed RPC on desktop.
  if (isElectronPg()) {
    const res = await invokeMfgRpc('resolveAccount', { functionKey: 'default_production_loss', fallbackCode: PRODUCTION_LOSS_ACCOUNT_CODE });
    if (!res.success) return null;
    const id = res.rows?.[0]?.id;
    return id ? String(id) : null;
  }
  const adapter = await getDbAdapter();
  const daRes = await adapter.query<{ account_id: string }>(
    `SELECT account_id FROM default_accounts WHERE company_id = $1 AND function_key = 'default_production_loss'`,
    [companyId]
  );
  if (daRes.rows?.[0]?.account_id) return String(daRes.rows[0].account_id);
  return findAccountByCodeLocal(companyId, PRODUCTION_LOSS_ACCOUNT_CODE);
}

/**
 * Resolve the finished-goods GL account for a completed work order's output:
 * default_accounts(default_finished_goods) → code 11303
 * → product-type default → default_accounts(default_inventory) → code 11301.
 * (IAS 2: finished goods are tracked separately from raw materials, so the
 * FG-specific configuration wins over the raw-material per-type override.
 * The per-type override is kept as a fallback for companies that deliberately
 * use per-type stock accounts.)
 */
async function resolveFinishedGoodsAccountId(companyId: string, productId: string): Promise<string | null> {
  // Phase-75: same precedence chain via typed RPCs on desktop
  // (FG default→11303 UNION, product-type account, inventory UNION).
  if (isElectronPg()) {
    const fg = await invokeMfgRpc('resolveAccount', { functionKey: 'default_finished_goods', fallbackCode: '11303' });
    const fgId = fg.success ? (fg.rows?.[0]?.id as string | undefined) : undefined;
    if (fgId) return String(fgId);
    const ptRes = await invokeMfgRpc('getProductTypeInventoryAccount', { productId });
    const ptId = ptRes.success ? (ptRes.rows?.[0]?.default_inventory_account_id as string | null | undefined) : null;
    if (ptId) return String(ptId);
    const inv = await invokeMfgRpc('resolveAccount', { functionKey: 'default_inventory', fallbackCode: '11301' });
    if (!inv.success) return null;
    const invId = inv.rows?.[0]?.id;
    return invId ? String(invId) : null;
  }
  const adapter = await getDbAdapter();
  const daRes = await adapter.query<{ account_id: string }>(
    `SELECT account_id FROM default_accounts WHERE company_id = $1 AND function_key = 'default_finished_goods'`,
    [companyId]
  );
  const fgByCode = daRes.rows?.[0]?.account_id ? null : await findAccountByCodeLocal(companyId, '11303');
  const ptRes = (daRes.rows?.[0]?.account_id || fgByCode)
    ? null
    : await adapter.query<{ default_inventory_account_id: string | null }>(
        `SELECT pt.default_inventory_account_id
           FROM products p
           LEFT JOIN product_types pt ON pt.id = p.product_type_id
          WHERE p.id = $1::uuid AND p.company_id = $2::uuid LIMIT 1`,
        [productId, companyId]
      );
  const invRes = (daRes.rows?.[0]?.account_id || fgByCode || ptRes?.rows?.[0]?.default_inventory_account_id)
    ? null
    : await adapter.query<{ account_id: string }>(
        `SELECT account_id FROM default_accounts WHERE company_id = $1 AND function_key = 'default_inventory'`,
        [companyId]
      );
  return String(daRes.rows?.[0]?.account_id || fgByCode || ptRes?.rows?.[0]?.default_inventory_account_id || invRes?.rows?.[0]?.account_id || '') || findAccountByCodeLocal(companyId, '11301');
}

export const manufacturingApi = {
  // ─── BOM ──────────────────────────────────────────────────────────────────
  async getBoms(companyId: string, ownedByUserId?: string): Promise<{ success: boolean; data?: BOM[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (ownedByUserId) {
        const uidValidation = validateInput(uuidSchema, ownedByUserId);
        if (!uidValidation.success) return { success: false, error: uidValidation.error };
      }
      if (isElectronPg()) {
        const result = await invokeMfgRpc('getBoms', { ownedByUserId: ownedByUserId || null });
        return result.success
          ? { success: true, data: (result.rows || []).map((r) => mapBomRow(r)) }
          : { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      let sql = `SELECT b.*, COALESCE(p.name_ar, p.name_en) as product_name FROM boms b LEFT JOIN products p ON b.product_id = p.id WHERE b.company_id = $1`;
      const params: unknown[] = [companyId];
      if (ownedByUserId) {
        sql += ' AND (b.created_by = $2 OR b.created_by IS NULL)';
        params.push(ownedByUserId);
      }
      sql += ' ORDER BY b.version DESC';
      const result = await adapter.query(sql, params);
      if (result.success) {
        const rows = (result.rows || []).map((r: Record<string, unknown>) => mapBomRow(r));
        return { success: true, data: rows };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getBomById(id: string, companyId: string): Promise<{ success: boolean; data?: { bom: BOM; lines: BOMLine[] }; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokeMfgRpc('getBomById', { id });
        if (!result.success) return { success: false, error: result.error };
        const row = result.rows?.[0];
        if (!row) return { success: false, error: 'Not found' };
        const bom = mapBomRow(row);
        const lines = parseJsonLines(row.lines).map(mapBomLineRow);
        return { success: true, data: { bom, lines } };
      }
      const adapter = await getDbAdapter();
      const bomRes = await adapter.query(
        'SELECT b.*, COALESCE(p.name_ar, p.name_en) AS product_name FROM boms b LEFT JOIN products p ON b.product_id = p.id AND p.company_id = $2::uuid WHERE b.id = $1 AND b.company_id = $2 LIMIT 1',
        [id, companyId]
      );
      if (!bomRes.success || !bomRes.rows?.[0]) return { success: false, error: bomRes.error || 'Not found' };
      const bom = mapBomRow(bomRes.rows[0] as Record<string, unknown>);
      const linesRes = await adapter.query(
        `SELECT l.*, COALESCE(p.name_ar, p.name_en) AS material_name, p.code AS material_code, p.unit AS material_unit
           FROM bom_lines l LEFT JOIN products p ON l.material_id = p.id AND p.company_id = $2::uuid
          WHERE l.bom_id = $1`,
        [id, companyId]
      );
      const lines = (linesRes.rows || []).map((r: Record<string, unknown>) => mapBomLineRow(r));
      return { success: true, data: { bom, lines } };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createBom(data: Omit<BOM, 'id'> & { lines: Omit<BOMLine, 'id' | 'bomId'>[] }, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createBomSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      // Zod defaults (isActive=true, outputQuantity=1) MUST reach the INSERT.
      // Raw `data` loses them → `is_active` NULL → generic "حقل إلزامي مفقود".
      const bom = validation.data;
      if (isElectronPg()) {
        const result = await invokeMfgRpc('createBom', {
          productId: bom.productId,
          version: bom.version,
          isActive: bom.isActive,
          outputQuantity: bom.outputQuantity,
          totalCost: bom.totalCost,
          notes: bom.notes,
          lines: bom.lines.map((l) => ({ materialId: l.materialId, quantity: l.quantity, unitCost: l.unitCost })),
        });
        if (!result.success) return { success: false, error: result.error };
        const first = result.rows?.[0];
        return first?.id ? { success: true, id: String(first.id) } : { success: false, error: 'Insert failed' };
      }
      // Single atomic CTE (same shape as the Electron RPC handler): header +
      // lines insert together, so a failed lines insert can never leave an
      // orphaned BOM header. Also avoids the `adapter.transaction` result
      // shape mismatch (`results[0]` is `{rows, rowCount}`, not a row array).
      const adapter = await getDbAdapter();
      const params: unknown[] = [bom.companyId, bom.productId, bom.version, bom.isActive, bom.outputQuantity, bom.totalCost ?? null, bom.notes ?? null, safeUserId(_userId)];
      const rowValues: string[] = [];
      let idx = 9;
      for (const l of bom.lines) {
        rowValues.push(`($${idx}::uuid, $${idx + 1}::numeric, $${idx + 2}::numeric, $${idx + 3}::numeric)`);
        params.push(l.materialId, l.quantity, l.unitCost ?? 0, (l.quantity || 0) * (l.unitCost || 0));
        idx += 4;
      }
      const result = await adapter.query<{ id: string }>(`WITH bom AS (
        INSERT INTO boms (company_id, product_id, version, is_active, output_quantity, total_cost, notes, created_by)
        VALUES ($1::uuid, $2::uuid, $3, $4, $5::numeric, $6::numeric, $7, $8::uuid) RETURNING id
      ), lines AS (
        INSERT INTO bom_lines (bom_id, material_id, quantity, unit_cost, total_cost)
        SELECT bom.id, v.material_id, v.quantity, v.unit_cost, v.total_cost
        FROM bom JOIN (VALUES ${rowValues.join(', ')}) v(material_id, quantity, unit_cost, total_cost) ON true
      ) SELECT id FROM bom`, params);
      const first = result.rows?.[0];
      return first?.id ? { success: true, id: String(first.id) } : { success: false, error: result.error || 'Insert failed' };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateBom(id: string, companyId: string, _userId?: string, data: Partial<Omit<BOM, 'id' | 'companyId'>> & { lines?: Partial<BOMLine>[] } = {}): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokeMfgRpc('updateBom', {
          data: {
            id,
            productId: data.productId ?? undefined,
            version: data.version ?? undefined,
            isActive: data.isActive ?? undefined,
            outputQuantity: data.outputQuantity ?? undefined,
            totalCost: data.totalCost ?? undefined,
            notes: data.notes ?? undefined,
            lines: data.lines === undefined ? undefined : data.lines.map((l) => ({ materialId: l.materialId, quantity: l.quantity, unitCost: l.unitCost })),
          },
        });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;
      if (data.productId !== undefined) { fields.push(`product_id = $${idx++}`); values.push(data.productId); }
      if (data.version !== undefined) { fields.push(`version = $${idx++}`); values.push(data.version); }
      if (data.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(data.isActive); }
      if (data.outputQuantity !== undefined) { fields.push(`output_quantity = $${idx++}`); values.push(data.outputQuantity); }
      if (data.totalCost !== undefined) { fields.push(`total_cost = $${idx++}`); values.push(data.totalCost); }
      if (data.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(data.notes); }

      fields.push(`updated_at = NOW()`);
      fields.push(`updated_by = $${idx++}`);
      values.push(_userId ?? null);

      // Header + materials travel in ONE transaction. They used to be three
      // fire-and-forget statements ending in an unconditional `success: true`:
      // a failed header left the old materials deleted, and a failed re-insert
      // left a BOM with NO materials — which the availability calculator then
      // reads as "nothing to consume".
      const tx: Array<{ sql: string; params?: unknown[] }> = [];
      if (fields.length > 0) { values.push(id); values.push(companyId); tx.push({ sql: `UPDATE boms SET ${fields.join(', ')} WHERE id = $${idx} AND company_id = $${idx + 1}`, params: values }); }
      if (data.lines) {
        tx.push({
          sql: 'DELETE FROM bom_lines WHERE bom_id = $1 AND $2 = (SELECT company_id FROM boms WHERE id = $1)',
          params: [id, companyId],
        });
        const ins = buildInsertStatement('bom_lines', ['bom_id', 'material_id', 'quantity', 'unit_cost', 'total_cost'],
          data.lines.map(l => [id, l.materialId, l.quantity, l.unitCost, (l.quantity || 0) * (l.unitCost || 0)]));
        if (ins) tx.push(ins);
      }
      if (tx.length > 0) {
        const txRes = await adapter.transaction(tx);
        if (!txRes.success) return { success: false, error: txRes.error || 'تعذّر حفظ بيانات قائمة المواد' };
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteBom(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokeMfgRpc('deleteBom', { id });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      // bom_lines.bom_id carries ON DELETE CASCADE, so the parent delete is the
      // only statement needed. The explicit child delete that used to precede it
      // destroyed the BOM's materials even when the parent delete failed.
      const result = await adapter.query('DELETE FROM boms WHERE id = $1 AND company_id = $2', [id, companyId]);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Work Orders ──────────────────────────────────────────────────────────
  async getWorkOrders(companyId: string, ownedByUserId?: string, opts?: { includeDeleted?: boolean }): Promise<{ success: boolean; data?: WorkOrder[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (ownedByUserId) {
        const uidValidation = validateInput(uuidSchema, ownedByUserId);
        if (!uidValidation.success) return { success: false, error: uidValidation.error };
      }
      if (isElectronPg()) {
        const result = await invokeMfgRpc('getWorkOrders', { ownedByUserId: ownedByUserId || null, includeDeleted: opts?.includeDeleted === true });
        return result.success
          ? { success: true, data: (result.rows || []).map((r) => mapWorkOrderRow(r)) }
          : { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      let sql = `SELECT w.*, p.name_ar as product_name, e.full_name as supervisor_name FROM work_orders w LEFT JOIN products p ON w.product_id = p.id LEFT JOIN employees e ON w.supervisor_id = e.id WHERE w.company_id = $1`;
      const params: unknown[] = [companyId];
      if (ownedByUserId) {
        sql += ' AND (w.created_by = $2 OR w.created_by IS NULL)';
        params.push(ownedByUserId);
      }
      if (!opts?.includeDeleted) sql += ' AND w.deleted_at IS NULL';
      sql += ' ORDER BY w.order_number DESC';
      const result = await adapter.query(sql, params);
      if (result.success) {
        const rows = (result.rows || []).map((r: Record<string, unknown>) => mapWorkOrderRow(r));
        return { success: true, data: rows };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getWorkOrderById(id: string, companyId: string): Promise<{ success: boolean; data?: { workOrder: WorkOrder; lines: WorkOrderLine[] }; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokeMfgRpc('getWorkOrderById', { id });
        if (!result.success) return { success: false, error: result.error };
        const row = result.rows?.[0];
        if (!row) return { success: false, error: 'Not found' };
        const workOrder = mapWorkOrderRow(row);
        const lines = parseJsonLines(row.lines).map(mapWorkOrderLineRow);
        return { success: true, data: { workOrder, lines } };
      }
      const adapter = await getDbAdapter();
      const sql = 'SELECT w.*, p.name_ar as product_name, e.full_name as supervisor_name, COALESCE(b.output_quantity, 1) AS bom_output_quantity FROM work_orders w LEFT JOIN products p ON w.product_id = p.id LEFT JOIN employees e ON w.supervisor_id = e.id LEFT JOIN boms b ON b.id = w.bom_id WHERE w.id = $1 AND w.company_id = $2 LIMIT 1';
      const res = await adapter.query(sql, [id, companyId]);
      if (!res.success || !res.rows?.[0]) return { success: false, error: res.error || 'Not found' };
      const workOrder = mapWorkOrderRow(res.rows[0] as Record<string, unknown>);
      const linesRes = await adapter.query('SELECT l.*, p.name_ar as material_name FROM work_order_consumptions l LEFT JOIN products p ON l.material_id = p.id AND p.company_id = $2::uuid WHERE l.work_order_id = $1', [id, companyId]);
      const lines = (linesRes.rows || []).map((r: Record<string, unknown>) => mapWorkOrderLineRow(r));
      return { success: true, data: { workOrder, lines } };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createWorkOrder(data: Omit<WorkOrder, 'id'> & { lines: Omit<WorkOrderLine, 'id' | 'workOrderId'>[] }, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createWorkOrderSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      // Zod defaults must be carried into the INSERT — raw `data` loses
      // `status: 'planned'` (the DB then holds NULL and the state machine
      // refuses to start the order). Same contract as createInvoice/createAccount.
      const order = validation.data;
      // Lot number is generated here (API layer) so the normal screens and the
      // AI agent share one implementation. Format: YYYYMMDD-NNN.
      const batchNumber = order.batchNumber && String(order.batchNumber).trim() !== ''
        ? String(order.batchNumber).trim()
        : await generateBatchNumber(order.companyId);
      // Server-side source of truth (best practice): estimated total cost is
      // ALWAYS materials + production costs. The UI computes it live, but the
      // server recomputes so a stale/malicious client can never desync it.
      const materialsTotal = (order.lines || []).reduce((s, l) => s + (Number(l.plannedQuantity) || 0) * (Number(l.unitCost) || 0), 0);
      const costsTotal = (order.productionCosts || []).reduce((s, c) => s + (Number(c.amount) || 0), 0);
      const autoTotalCost = Math.round((materialsTotal + costsTotal) * 100) / 100;
      if (isElectronPg()) {
        const result = await invokeMfgRpc('createWorkOrder', {
          orderNumber: order.orderNumber,
          productId: order.productId,
          bomId: order.bomId ?? null,
          quantity: order.quantity,
          status: order.status,
          plannedStartDate: order.plannedStartDate ?? null,
          plannedEndDate: order.plannedEndDate ?? null,
          totalCost: autoTotalCost,
          batchNumber,
          supervisorId: order.supervisorId ?? null,
          productionCosts: order.productionCosts ?? [],
          notes: order.notes ?? null,
          lines: (order.lines || []).map((l) => ({ materialId: l.materialId, plannedQuantity: l.plannedQuantity, unitCost: l.unitCost })),
        });
        if (!result.success) return { success: false, error: result.error };
        const first = result.rows?.[0];
        return first?.id ? { success: true, id: String(first.id) } : { success: false, error: 'Insert failed' };
      }
      // Single atomic CTE (same shape as the Electron RPC handler): header +
      // consumption lines insert together; avoids the `adapter.transaction`
      // result shape mismatch (`results[0]` is `{rows, rowCount}`, not rows).
      const adapter = await getDbAdapter();
      const params: unknown[] = [order.companyId, order.orderNumber, order.productId, order.bomId ?? null, order.quantity, order.status, order.plannedStartDate ?? null, order.plannedEndDate ?? null, autoTotalCost, batchNumber, safeUserId(order.supervisorId), JSON.stringify(order.productionCosts ?? []), order.notes ?? null, safeUserId(_userId)];
      let sql = `WITH wo AS (
        INSERT INTO work_orders (company_id, order_number, product_id, bom_id, quantity, status, planned_start_date, planned_end_date, total_cost, batch_number, supervisor_id, production_costs, notes, created_by)
        VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::numeric, $6, $7::date, $8::date, $9::numeric, $10, $11::uuid, $12::jsonb, $13, $14::uuid) RETURNING id
      )`;
      const woLines = order.lines || [];
      if (woLines.length > 0) {
        const rowValues: string[] = [];
        let idx = 15;
        for (const l of woLines) {
          rowValues.push(`($${idx}::uuid, $${idx + 1}::numeric, $${idx + 2}::numeric)`);
          params.push(l.materialId, l.plannedQuantity, l.unitCost ?? 0);
          idx += 3;
        }
        sql += `, cons AS (
          INSERT INTO work_order_consumptions (work_order_id, material_id, planned_quantity, unit_cost)
          SELECT wo.id, v.material_id, v.planned_quantity, v.unit_cost
          FROM wo JOIN (VALUES ${rowValues.join(', ')}) v(material_id, planned_quantity, unit_cost) ON true
        )`;
      }
      sql += ' SELECT id FROM wo';
      const result = await adapter.query<{ id: string }>(sql, params);
      const first = result.rows?.[0];
      return first?.id ? { success: true, id: String(first.id) } : { success: false, error: result.error || 'Insert failed' };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Preview the next auto-generated batch/lot number (YYYYMMDD-NNN) without
   * creating anything. Used by the form to show the number before saving;
   * the API regenerates it on create when batchNumber is left empty.
   */
  async getNextBatchNumber(companyId: string): Promise<{ success: boolean; number?: string; error?: string }> {
    try {
      const validation = validateInput(companyIdSchema, companyId);
      if (!validation.success) return { success: false, error: validation.error };
      return { success: true, number: await generateBatchNumber(companyId) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateWorkOrder(id: string, companyId: string, _userId?: string, data: Partial<Omit<WorkOrder, 'id' | 'companyId'>> & { lines?: Partial<WorkOrderLine>[] } = {}): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Document immutability (best practice): consumption lines are frozen
      // once the order leaves "planned" — stock movements and the WIP posting
      // already reference them. The edit form always sends the lines back, so
      // only an ACTUAL modification is rejected (identical lines pass).
      if (data.lines !== undefined) {
        const adapter = await getDbAdapter();
        // Phase-76: status + current-lines probes via typed RPCs on desktop.
        let st = '';
        let curRows: Array<Record<string, unknown>> | undefined;
        if (isElectronPg()) {
          const stRes = await invokeMfgRpc('getWorkOrderById', { id });
          if (!stRes.success) return { success: false, error: stRes.error };
          st = stRes.rows?.[0]?.status ? String(stRes.rows[0].status) : '';
          if (st && st !== 'planned') {
            const curRes = await invokeMfgRpc('getWorkOrderConsumptions', { id });
            if (!curRes.success) return { success: false, error: curRes.error };
            curRows = curRes.rows || [];
          }
        } else {
          const stRes = await adapter.query(
            `SELECT status FROM work_orders WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
            [id, companyId]
          );
          st = stRes.rows?.[0]?.status ? String(stRes.rows[0].status) : '';
          if (st && st !== 'planned') {
            const curRes = await adapter.query(
              `SELECT material_id, planned_quantity, unit_cost FROM work_order_consumptions WHERE work_order_id = $1::uuid`,
              [id]
            );
            curRows = (curRes.rows || []) as Array<Record<string, unknown>>;
          }
        }
        if (st && st !== 'planned') {
          const fmt = (mid: unknown, qty: unknown, uc: unknown) => `${String(mid)}:${Number(qty) || 0}:${Number(uc) || 0}`;
          const current = (curRows || [])
            .map((r) => fmt(r.material_id, r.planned_quantity, r.unit_cost)).sort();
          const incoming = data.lines
            .filter((l) => l.materialId && Number(l.plannedQuantity) > 0)
            .map((l) => fmt(l.materialId, l.plannedQuantity, l.unitCost)).sort();
          if (JSON.stringify(current) !== JSON.stringify(incoming)) {
            return { success: false, error: 'لا يمكن تعديل مواد أمر التشغيل بعد البدء — عدّل الكميات الفعلية عند الإكمال' };
          }
        }
      }
      if (isElectronPg()) {
        // Auto-recompute total cost whenever the cost drivers change.
        // The server reads the CURRENT lines/production costs from the DB when
        // the incoming payload doesn't carry them, then applies the same
        // formula as createWorkOrder (materials + production costs).
        let linesForCost: { materialId: string; plannedQuantity: number; unitCost: number }[] | undefined;
        let pcsForCost: ProductionCost[] | undefined;
        const costRelevant = data.lines !== undefined || data.productionCosts !== undefined;
        if (costRelevant) {
          // Phase-76: cost inputs via typed RPC (inside the desktop branch).
          const curRes = await invokeMfgRpc('getWorkOrderCostInputs', { id });
          const curRows = (curRes.rows || []) as Record<string, unknown>[];
          const curStatus = curRows[0]?.status ? String(curRows[0].status) : '';
          // Completed orders keep their final posted cost — the estimate stays
          // live only while the order is still editable (planned/in_progress).
          if (curStatus !== 'completed') {
            const curPcs = parseProductionCosts(curRows[0]?.production_costs);
            linesForCost = data.lines
              ? (data.lines as { materialId?: string; plannedQuantity?: number; unitCost?: number }[])
                  .filter((l) => l.materialId && Number(l.plannedQuantity) > 0)
                  .map((l) => ({ materialId: String(l.materialId), plannedQuantity: Number(l.plannedQuantity), unitCost: Number(l.unitCost) || 0 }))
              : curRows.map((r) => ({ materialId: String(r.material_id), plannedQuantity: Number(r.planned_quantity) || 0, unitCost: Number(r.unit_cost) || 0 }));
            pcsForCost = data.productionCosts ?? curPcs;
          }
        }
        const materialsTotal = (linesForCost || []).reduce((s, l) => s + l.plannedQuantity * l.unitCost, 0);
        const costsTotal = (pcsForCost || []).reduce((s, c) => s + (Number(c.amount) || 0), 0);
        const autoTotalCost = (linesForCost !== undefined || pcsForCost !== undefined)
          ? Math.round((materialsTotal + costsTotal) * 100) / 100
          : undefined;
        const result = await invokeMfgRpc('updateWorkOrder', {
          data: {
            id,
            orderNumber: data.orderNumber ?? undefined,
            productId: data.productId ?? undefined,
            bomId: data.bomId ?? undefined,
            quantity: data.quantity ?? undefined,
            producedQuantity: data.producedQuantity ?? undefined,
            status: data.status ?? undefined,
            plannedStartDate: data.plannedStartDate ?? undefined,
            plannedEndDate: data.plannedEndDate ?? undefined,
            actualStartDate: data.actualStartDate ?? undefined,
            actualEndDate: data.actualEndDate ?? undefined,
            totalCost: autoTotalCost ?? data.totalCost ?? undefined,
            batchNumber: data.batchNumber ?? undefined,
            supervisorId: data.supervisorId ?? undefined,
            productionCosts: data.productionCosts ?? undefined,
            notes: data.notes ?? undefined,
            lines: data.lines === undefined ? undefined : data.lines.map((l) => ({
              materialId: l.materialId,
              plannedQuantity: l.plannedQuantity,
              actualQuantity: l.actualQuantity,
              unitCost: l.unitCost,
              actualUnitCost: l.actualUnitCost,
            })),
          },
        });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;
      if (data.orderNumber !== undefined) { fields.push(`order_number = $${idx++}`); values.push(data.orderNumber); }
      if (data.productId !== undefined) { fields.push(`product_id = $${idx++}`); values.push(data.productId); }
      if (data.bomId !== undefined) { fields.push(`bom_id = $${idx++}`); values.push(data.bomId); }
      if (data.quantity !== undefined) { fields.push(`quantity = $${idx++}`); values.push(data.quantity); }
      if (data.producedQuantity !== undefined) { fields.push(`produced_quantity = $${idx++}`); values.push(data.producedQuantity); }
      if (data.status !== undefined) { fields.push(`status = $${idx++}`); values.push(data.status); }
      if (data.plannedStartDate !== undefined) { fields.push(`planned_start_date = $${idx++}`); values.push(data.plannedStartDate); }
      if (data.plannedEndDate !== undefined) { fields.push(`planned_end_date = $${idx++}`); values.push(data.plannedEndDate); }
      if (data.actualStartDate !== undefined) { fields.push(`actual_start_date = $${idx++}`); values.push(data.actualStartDate); }
      if (data.actualEndDate !== undefined) { fields.push(`actual_end_date = $${idx++}`); values.push(data.actualEndDate); }
      // Auto-recompute estimated total cost (same formula as create) whenever
      // the cost drivers are part of this update. For non-completed orders the
      // estimate stays live; completed orders keep their final posted cost.
      const costRelevant = data.lines !== undefined || data.productionCosts !== undefined;
      if (costRelevant) {
        const stRes2 = await adapter.query(
          `SELECT status FROM work_orders WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [id, companyId]
        );
        const st2 = stRes2.rows?.[0]?.status ? String(stRes2.rows[0].status) : '';
        if (st2 !== 'completed') {
          const curRes = await adapter.query(
            `SELECT c.material_id, c.planned_quantity, c.unit_cost, w.production_costs
               FROM work_orders w
               JOIN work_order_consumptions c ON c.work_order_id = w.id
              WHERE w.id = $1::uuid AND w.company_id = $2::uuid`,
            [id, companyId]
          );
          const curRows = (curRes.rows || []) as Record<string, unknown>[];
          const effLines = data.lines
            ? data.lines.filter((l) => l.materialId && Number(l.plannedQuantity) > 0)
            : curRows.map((r) => ({ materialId: String(r.material_id), plannedQuantity: Number(r.planned_quantity) || 0, unitCost: Number(r.unit_cost) || 0 }));
          const effPcs = data.productionCosts ?? parseProductionCosts(curRows[0]?.production_costs);
          const mTotal = effLines.reduce((s, l) => s + Number(l.plannedQuantity || 0) * Number(l.unitCost || 0), 0);
          const cTotal = effPcs.reduce((s, c) => s + (Number(c.amount) || 0), 0);
          fields.push(`total_cost = $${idx++}`);
          values.push(Math.round((mTotal + cTotal) * 100) / 100);
        }
      } else if (data.totalCost !== undefined) {
        fields.push(`total_cost = $${idx++}`);
        values.push(data.totalCost);
      }
      if (data.batchNumber !== undefined) { fields.push(`batch_number = $${idx++}`); values.push(data.batchNumber || null); }
      if (data.supervisorId !== undefined) { fields.push(`supervisor_id = $${idx++}`); values.push(safeUserId(data.supervisorId)); }
      if (data.productionCosts !== undefined) { fields.push(`production_costs = $${idx++}::jsonb`); values.push(JSON.stringify(data.productionCosts ?? [])); }
      if (data.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(data.notes); }

      fields.push(`updated_at = NOW()`);
      fields.push(`updated_by = $${idx++}`);
      values.push(_userId ?? null);

      // Header + material plan in ONE transaction (same reason as updateBom:
      // three discarded statements let a failed edit leave the work order with
      // no materials, or with a new header over the old plan).
      const tx: Array<{ sql: string; params?: unknown[] }> = [];
      if (fields.length > 0) { values.push(id); values.push(companyId); tx.push({ sql: `UPDATE work_orders SET ${fields.join(', ')} WHERE id = $${idx} AND company_id = $${idx + 1}`, params: values }); }
      if (data.lines) {
        tx.push({
          sql: 'DELETE FROM work_order_consumptions WHERE work_order_id = $1 AND $2 = (SELECT company_id FROM work_orders WHERE id = $1)',
          params: [id, companyId],
        });
        const ins = buildInsertStatement('work_order_consumptions', ['work_order_id', 'material_id', 'planned_quantity', 'actual_quantity', 'unit_cost', 'actual_unit_cost'],
          data.lines.map(l => [id, l.materialId, l.plannedQuantity, l.actualQuantity, l.unitCost, l.actualUnitCost]));
        if (ins) tx.push(ins);
      }
      if (tx.length > 0) {
        const txRes = await adapter.transaction(tx);
        if (!txRes.success) return { success: false, error: txRes.error || 'تعذّر حفظ بيانات أمر التشغيل' };
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteWorkOrder(id: string, companyId: string, reason?: string, userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Soft delete (0018): a reason is mandatory — it is persisted on the row.
      const reasonError = validateDeleteReason(reason);
      if (reasonError) return { success: false, error: reasonError };
      if (isElectronPg()) {
        const result = await invokeMfgRpc('deleteWorkOrder', { id, reason: String(reason).trim() });
        if (!result.success) return { success: false, error: result.error };
        if (!result.rows || result.rows.length === 0) {
          return { success: false, error: 'لا يمكن حذف أمر الإنتاج في حالته الحالية (يُحذف المخطط أو الملغي فقط) أو أنه غير موجود' };
        }
        return { success: true };
      }
      const adapter = await getDbAdapter();
      // Soft delete (0018): only orders that never touched the floor
      // (planned) or were already cancelled can be deleted; consumptions
      // stay attached to the flagged row for audit/review.
      const check = await adapter.query(
        'SELECT status, deleted_at FROM work_orders WHERE id = $1 AND company_id = $2',
        [id, companyId]
      );
      if (!check.success || !check.rows?.[0]) {
        return { success: false, error: 'Work order not found' };
      }
      const wo = check.rows[0] as Record<string, unknown>;
      if (wo.deleted_at) {
        return { success: false, error: 'This work order is already deleted' };
      }
      if (!['planned', 'cancelled'].includes(String(wo.status))) {
        return { success: false, error: 'لا يمكن حذف أمر إنتاج قيد التنفيذ أو مكتمل — ألغِ الأمر أولاً' };
      }
      const result = await adapter.query<{ id: string }>(
        `UPDATE work_orders
            SET deleted_at = NOW(), deleted_by = $3, deleted_reason = $4, updated_by = $3, updated_at = NOW()
          WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL AND status IN ('planned', 'cancelled')
          RETURNING id`,
        [id, companyId, safeUserId(userId), String(reason).trim()]
      );
      if (!result.success) return { success: false, error: result.error };
      if (!result.rows || result.rows.length === 0) return { success: false, error: 'Work order not found' };
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Production Flow (MRP-lite) ───────────────────────────────────────────
  //
  // Best-practice shop-floor lifecycle:
  //   planned ──start──▶ in_progress ──complete──▶ completed
  //  · start    ISSUES raw materials to the floor (stock 'out', atomic) after
  //             verifying availability — fails with a per-material shortage
  //             report instead of silently going negative.
  //  · complete RECEIVES finished goods into the chosen output warehouse and
  //            posts consumption DELTAS (actual vs issued), rolling total_cost
  //            from actual quantities × actual unit costs.
  // Both run through runTransaction so they work on Electron (guarded
  // db:internal-transaction) AND PGlite without extra RPC handlers.

  async getBomAvailability(
    companyId: string,
    bomId: string,
    quantity: number,
  ): Promise<{
    success: boolean;
    error?: string;
    data?: {
      lines: Array<{ materialId: string; materialName?: string; required: number; available: number; sufficient: boolean }>;
      maxProducible: number | null;
      maxBatches: number | null;
      outputQuantity: number;
      fullyAvailable: boolean;
    };
  }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id: bomId, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // `quantity` = number of BOM batches requested (work-order semantics).
      const batches = Math.max(0, Number(quantity) || 0);

      const adapter = await getDbAdapter();
      // Phase-76: BOM header (existing getBomById) + availability lines
      // via typed RPCs on desktop; computation below is shared.
      let outputQuantity: number;
      let availRows: Array<Record<string, unknown>>;
      if (isElectronPg()) {
        const bomRes = await invokeMfgRpc('getBomById', { id: bomId });
        if (!bomRes.success || !bomRes.rows?.[0]) return { success: false, error: 'التركيبة غير موجودة' };
        outputQuantity = Math.max(Number(bomRes.rows[0].output_quantity) || 1, 0.0001);
        const r = await invokeMfgRpc('getBomAvailabilityLines', { bomId, batches });
        if (!r.success) return { success: false, error: r.error };
        availRows = r.rows || [];
      } else {
        const bomRes = await adapter.query(
          `SELECT output_quantity FROM boms WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [bomId, companyId]
        );
        if (!bomRes.success || !bomRes.rows?.[0]) return { success: false, error: 'التركيبة غير موجودة' };
        outputQuantity = Math.max(Number(bomRes.rows[0].output_quantity) || 1, 0.0001);
        const res = await adapter.query(
          `SELECT l.material_id,
                  p.name_ar AS material_name,
                  l.quantity AS per_batch,
                  l.quantity * $3::numeric AS required,
                  COALESCE(SUM(s.quantity), 0) AS available
             FROM bom_lines l
             LEFT JOIN products p ON p.id = l.material_id
             LEFT JOIN stock s ON s.product_id = l.material_id AND s.company_id = $1::uuid
            WHERE l.bom_id = $2::uuid
            GROUP BY l.material_id, p.name_ar, l.quantity`,
          [companyId, bomId, batches]
        );
        if (!res.success) return { success: false, error: res.error };
        availRows = (res.rows || []) as Array<Record<string, unknown>>;
      }

      const lines = availRows.map((r: Record<string, unknown>) => {
        const required = Number(r.required) || 0;
        const available = Number(r.available) || 0;
        return {
          materialId: String(r.material_id),
          materialName: r.material_name ? String(r.material_name) : undefined,
          required,
          available,
          sufficient: available >= required,
        };
      });
      // Max whole batches producible (floor per material), then in units.
      const batchRatios = availRows
        .map((r: Record<string, unknown>) => ({ perBatch: Number(r.per_batch) || 0, available: Number(r.available) || 0 }))
        .filter((l) => l.perBatch > 0)
        .map((l) => Math.floor(l.available / l.perBatch));
      const maxBatches = batchRatios.length === 0 ? null : Math.min(...batchRatios);
      const maxProducible = maxBatches == null ? null : Math.floor(maxBatches * outputQuantity * 10000) / 10000;
      const fullyAvailable = lines.every((l) => l.sufficient);

      return { success: true, data: { lines, maxProducible, maxBatches, outputQuantity, fullyAvailable } };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async startWorkOrder(id: string, companyId: string, userId?: string): Promise<{ success: boolean; error?: string; data?: { warehouseId: string | null; issuedLines: number } }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };

      const adapter = await getDbAdapter();

      // Guard: only planned orders can start (idempotency by state machine).
      // Phase-77: snapshot via existing getWorkOrderById RPC on desktop.
      let woRow: { status: unknown; order_number?: unknown } | undefined;
      let woOk = false;
      if (isElectronPg()) {
        const r = await invokeMfgRpc('getWorkOrderById', { id });
        woOk = r.success && Boolean(r.rows?.[0]);
        woRow = r.rows?.[0] as { status: unknown; order_number?: unknown } | undefined;
        if (!woOk) return { success: false, error: 'أمر التشغيل غير موجود' };
      } else {
        const woRes = await adapter.query(
          `SELECT w.status, w.output_warehouse_id, w.order_number FROM work_orders w WHERE w.id = $1::uuid AND w.company_id = $2::uuid AND w.deleted_at IS NULL LIMIT 1`,
          [id, companyId]
        );
        woOk = Boolean(woRes.success && woRes.rows?.[0]);
        woRow = woRes.rows?.[0] as { status: unknown; order_number?: unknown } | undefined;
      }
      if (!woOk || !woRow) return { success: false, error: 'أمر التشغيل غير موجود' };
      if (String(woRow.status) !== 'planned') {
        return { success: false, error: 'لا يمكن بدء أمر غير مخطط — حالته الحالية ليست "مخطط"' };
      }
      // Phase 5: starting issues materials + posts the WIP JE dated today —
      // a closed fiscal year locks it like every other posting path.
      const { assertAccountingPeriodOpen: assertFiscalStart } = await import('@/modules/accounting/yearEnd');
      const fiscalStartGate = await assertFiscalStart(companyId, localToday(), adapter);
      if (!fiscalStartGate.open) {
        return { success: false, error: `السنة المالية ${fiscalStartGate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }
      const orderNumber = woRow.order_number ? String(woRow.order_number) : '';

      // Phase-77: consumptions + available stock via typed RPC on desktop.
      let consRows: Array<Record<string, unknown>>;
      if (isElectronPg()) {
        const r = await invokeMfgRpc('getStartConsumptions', { id });
        if (!r.success) return { success: false, error: r.error };
        consRows = r.rows || [];
      } else {
        const consRes = await adapter.query(
          `SELECT c.material_id, c.planned_quantity, c.unit_cost,
                  COALESCE(SUM(s.quantity), 0) AS available
             FROM work_order_consumptions c
              LEFT JOIN stock s ON s.product_id = c.material_id AND s.company_id = $2::uuid
            WHERE c.work_order_id = $1::uuid
            GROUP BY c.material_id, c.planned_quantity, c.unit_cost`,
          [id, companyId]
        );
        if (!consRes.success) return { success: false, error: consRes.error };
        consRows = (consRes.rows || []) as Record<string, unknown>[];
      }

      // Availability gate AGGREGATED per material — a material may appear on
      // several consumption lines; the TOTAL requirement must fit the stock.
      const reqByMaterial = new Map<string, number>();
      const availByMaterial = new Map<string, number>();
      for (const r of consRows) {
        const mid = String(r.material_id);
        reqByMaterial.set(mid, (reqByMaterial.get(mid) || 0) + (Number(r.planned_quantity) || 0));
        if (!availByMaterial.has(mid)) availByMaterial.set(mid, Number(r.available) || 0);
      }
      const shortages = [...reqByMaterial.entries()]
        .map(([material, req]) => ({ material, req, avail: availByMaterial.get(material) || 0 }))
        .filter((x) => x.avail < x.req);
      if (shortages.length > 0) {
        const detail = shortages.map((s) => `${s.material.slice(0, 8)}… مطلوب ${s.req} / متاح ${s.avail}`).join('، ');
        return { success: false, error: `المخزون لا يكفي لصرف الخامات (${detail})` };
      }

      // Phase 1: FIFO material issues consume oldest layers so the layer
      // ledger mirrors the stock that just left (same atomic batch below).
      const { getValuationMethod: getMethodStart, allocateFifoOutflow: allocStart, buildFifoConsumeStatements: consumeStart } =
        await import('@/core/utils/valuation');
      const startMethod = await getMethodStart(companyId, adapter);
      let startFifoStmts: Array<{ sql: string; params?: unknown[] }> = [];
      let startFifo: Array<{ layerId: string; qty: number }> = [];
      if (startMethod === 'fifo') {
        const issueItems = [...reqByMaterial.entries()]
          .map(([productId, baseQty]) => ({ productId, baseQty }))
          .filter((l) => l.baseQty > 0);
        if (issueItems.length > 0) {
          const alloc = await allocStart(companyId, issueItems, adapter);
          if (!alloc.success) return { success: false, error: alloc.error };
          startFifoStmts = consumeStart(companyId, alloc.consumptions)
            .map((s) => ({ sql: s.sql, params: (s.params ?? []) as unknown[] }));
          startFifo = alloc.consumptions.map((c) => ({ layerId: String(c.layerId), qty: Number(c.qty) || 0 }));
        }
      }

      // Issued-material cost per GL inventory account (for the WIP journal
      // entry): planned qty × unit cost, credited to each material's own
      // inventory account, debited in total to WIP (11302).
      let issuedCostTotal = 0;
      const issueCostByAccount = new Map<string, number>();
      for (const r of consRows) {
        const qty = Number(r.planned_quantity) || 0;
        const uc = Number(r.unit_cost) || 0;
        const cost = qty * uc;
        if (cost <= 0) continue;
        issuedCostTotal += cost;
        const accId = await resolveInventoryAccountId(companyId, String(r.material_id));
        if (!accId) {
          return { success: false, error: 'حساب المخزون غير موجود — قم بتهيئة الحسابات الافتراضية في الإعدادات' };
        }
        issueCostByAccount.set(accId, (issueCostByAccount.get(accId) || 0) + cost);
      }
      issuedCostTotal = Math.round(issuedCostTotal * 100) / 100;

      // Issue from the richest warehouse of each material (same one the
      // availability check read) — first active warehouse for FG is NOT used
      // here because raw materials live wherever stock rows say they are.
      const statements: Array<{ sql: string; params?: unknown[] }> = [];
      const issueRows: Array<{ materialId: string; warehouseId: string; quantity: number }> = [];
      // Phase-77: default warehouse via typed RPC on desktop.
      let defaultWh: string | null;
      if (isElectronPg()) {
        const r = await invokeMfgRpc('getFirstWarehouse');
        defaultWh = r.success && r.rows?.[0]?.id ? String(r.rows[0].id) : null;
      } else {
        const whRes = await adapter.query('SELECT id FROM warehouses WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1', [companyId]);
        defaultWh = whRes.success && whRes.rows?.[0]?.id ? String(whRes.rows[0].id) : null;
      }
      const issuedLines = consRows.length;

      // Phase 4: default source warehouse first (when it holds the planned
      // qty), else richest — resolved once, reused for every material.
      const { resolveDefaultWarehouse: resolveStartWh } = await import('@/core/utils/stockPolicy');
      const startPreferredWh = await resolveStartWh(companyId, 'issue', adapter);
      for (const r of consRows) {
        const materialId = String(r.material_id);
        const qty = Number(r.planned_quantity) || 0;
        if (qty <= 0) continue;
        // Phase-77: issue-warehouse resolution via typed RPC on desktop.
        let whId: string | null;
        if (isElectronPg()) {
          const r = await invokeMfgRpc('resolveIssueWarehouse', { materialId, preferredWarehouseId: startPreferredWh ?? null, quantity: qty });
          whId = (r.success && r.rows?.[0]?.warehouse_id ? String(r.rows[0].warehouse_id) : null) || defaultWh;
        } else {
          const whRes2 = await adapter.query(
            `SELECT COALESCE(
               (SELECT warehouse_id FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid AND quantity >= $4::numeric LIMIT 1),
               (SELECT st.warehouse_id FROM stock st WHERE st.company_id = $1::uuid AND st.product_id = $2::uuid ORDER BY st.quantity DESC LIMIT 1)
             ) AS warehouse_id`,
            [companyId, materialId, startPreferredWh, qty]
          );
          whId = whRes2.success && whRes2.rows?.[0]?.warehouse_id ? String(whRes2.rows[0].warehouse_id) : defaultWh;
        }
        if (!whId) continue;
        issueRows.push({ materialId, warehouseId: whId, quantity: qty });

        statements.push({
          sql: `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
          params: [companyId, materialId, whId],
        });
        statements.push({
          sql: `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_by) VALUES ($1::uuid, $2::uuid, $3::uuid, 'out', $4::numeric, $5, $6, $7)`,
          // reference = the HUMAN order number (WO-0001), never the UUID —
          // the inventory transactions screen shows references verbatim.
          params: [companyId, materialId, whId, qty, orderNumber || id, 'صرف خامات لأمر تشغيل', userId ?? null],
        });
        statements.push({
          sql: `UPDATE stock SET quantity = quantity - $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
          params: [qty, companyId, materialId, whId],
        });
      }

      // WIP journal entry (best practice — IAS 2): raw-material value leaves
      // inventory NOW (at issue) and parks in WIP until completion.
      //   DR 11302 WIP            — issued material cost (total)
      //   CR inventory account(s) — per material's own account
      let jeSpec: { reference: string; description: string; date: string; totalAmount: number; entries: Array<{ accountId: string; debit: number; credit: number; memo?: string }> } | null = null;
      if (issuedCostTotal > 0) {
        const wipAccountId = await resolveWipAccountId(companyId);
        if (!wipAccountId) {
          return { success: false, error: `حساب بضاعة تحت التشغيل (${WIP_ACCOUNT_CODE}) غير موجود في شجرة الحسابات` };
        }
        const entries: Array<{ accountId: string; debit: number; credit: number; memo?: string }> = [
          { accountId: wipAccountId, debit: issuedCostTotal, credit: 0, memo: `صرف خامات - ${orderNumber || id}` },
        ];
        for (const [accId, amount] of issueCostByAccount) {
          entries.push({ accountId: accId, debit: 0, credit: Math.round(amount * 100) / 100, memo: 'مواد خام مصروفة لأمر تشغيل' });
        }
        jeSpec = {
          reference: orderNumber || String(id),
          description: `صرف خامات أمر التشغيل ${orderNumber}`.trim(),
          date: localToday(),
          totalAmount: issuedCostTotal,
          entries,
        };
        statements.push(buildJournalEntryStatement(companyId, jeSpec));
      }

      statements.push({
        sql: `UPDATE work_orders SET status = 'in_progress', actual_start_date = CURRENT_DATE, wip_materials_cost = $3::numeric${userId ? ', updated_by = $4::uuid' : ''} WHERE id = $1::uuid AND company_id = $2::uuid`,
        params: userId ? [id, companyId, issuedCostTotal, userId] : [id, companyId, issuedCostTotal],
      });
      // Phase 1: FIFO layer consumption for the issued materials.
      statements.push(...startFifoStmts);

      // Phase-77: structured atomic issue on desktop (stock movements +
      // WIP JE + flip + FIFO decrements in one main-process transaction).
      if (isElectronPg()) {
        const res = await invokeMfgRpc('startWorkOrder', {
          id, orderNumber, issuedCostTotal, userId: userId ?? null,
          defaultWarehouseId: defaultWh, issues: issueRows, je: jeSpec, fifo: startFifo,
        });
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: { warehouseId: defaultWh, issuedLines } };
      }

      const result = await runTransaction(statements);
      if (!result.success) return { success: false, error: result.error };
      return { success: true, data: { warehouseId: defaultWh, issuedLines } };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async completeWorkOrder(
    id: string,
    companyId: string,
    opts: { producedQuantity?: number; outputWarehouseId?: string | null; userId?: string } = {},
  ): Promise<{ success: boolean; error?: string; data?: { producedQuantity: number; totalCost: number; unitCost: number; outputWarehouseId: string | null } }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };

      const adapter = await getDbAdapter();
      // Phase-78: completion snapshot via typed RPC on desktop.
      let wo: Record<string, unknown>;
      if (isElectronPg()) {
        const r = await invokeMfgRpc('getWorkOrderForCompletion', { id });
        if (!r.success || !r.rows?.[0]) return { success: false, error: 'أمر التشغيل غير موجود' };
        wo = r.rows[0] as Record<string, unknown>;
      } else {
        const woRes = await adapter.query(
          `SELECT w.status, w.quantity, w.produced_quantity, w.output_warehouse_id, w.bom_id, w.product_id,
                  w.order_number, w.production_costs, w.wip_materials_cost,
                  COALESCE(b.output_quantity, 1) AS bom_output_quantity
             FROM work_orders w
              LEFT JOIN boms b ON b.id = w.bom_id
            WHERE w.id = $1::uuid AND w.company_id = $2::uuid AND w.deleted_at IS NULL LIMIT 1`,
          [id, companyId]
        );
        if (!woRes.success || !woRes.rows?.[0]) return { success: false, error: 'أمر التشغيل غير موجود' };
        wo = woRes.rows[0] as Record<string, unknown>;
      }
      if (String(wo.status) !== 'in_progress') {
        return { success: false, error: 'الإكمال متاح فقط لأوامر قيد التشغيل — ابدأ الأمر أولاُ ليُصرف خاماته' };
      }
      // Phase 5: completion posts FG + variance JEs dated today — a closed
      // fiscal year locks it like every other posting path.
      const { assertAccountingPeriodOpen: assertFiscalComplete } = await import('@/modules/accounting/yearEnd');
      const fiscalCompleteGate = await assertFiscalComplete(companyId, localToday(), adapter);
      if (!fiscalCompleteGate.open) {
        return { success: false, error: `السنة المالية ${fiscalCompleteGate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }
      const productionCosts = parseProductionCosts(wo.production_costs);
      const productionCostsTotal = Math.round(productionCosts.reduce((s, c) => s + c.amount, 0) * 100) / 100;

  // Guard (IAS 2): production cost accounts 53101-53401 are intended as
      // intermediate capitalization accounts — ideally CREDITED only up to
      // their accumulated DEBIT balance (expenses booked via vouchers/payroll).
      // In pre-production / simplified flows the costs are entered directly
      // on the work order without a prior voucher, so a hard block would
      // freeze every completion. We keep the check as a soft warning: log
      // when overdraft occurs but allow completion. A strict block can be
      // re-enabled via settings.manufacturing.strictCostGuard when the
      // full expense→WIP flow is adopted.
      if (productionCosts.length > 0) {
        for (const pc of productionCosts) {
          const code = PRODUCTION_COST_ACCOUNT_CODES[pc.category as keyof typeof PRODUCTION_COST_ACCOUNT_CODES];
          if (!code) continue;
          const accId = await resolveProductionCostAccount(companyId, pc.category);
          if (!accId) continue;
          // Phase-78: balance probe via typed RPC on desktop.
          let balRaw: unknown;
          if (isElectronPg()) {
            const r = await invokeMfgRpc('getAccountBalance', { accountId: accId });
            if (!r.success) return { success: false, error: r.error };
            balRaw = r.rows?.[0]?.bal;
          } else {
            const balRes = await adapter.query(
              `SELECT COALESCE(SUM(debit - credit), 0) AS bal FROM journal_entries WHERE company_id = $1::uuid AND account_id = $2::uuid`,
              [companyId, accId]
            );
            if (!balRes.success) return { success: false, error: balRes.error };
            balRaw = (balRes.rows?.[0] as Record<string, unknown>)?.bal;
          }
          const bal = Math.round((Number(balRaw) || 0) * 100) / 100;
          if (pc.amount - bal > 0.01) {
            console.warn(`[manufacturing] cost overdraft: account ${code} bal ${bal.toFixed(2)} < required ${pc.amount.toFixed(2)} — allowing completion (pre-production soft guard)`);
          }
        }
      }

      // Expected output = number of batches × BOM output quantity per batch.
      // An absent/zero/non-positive produced quantity falls back to the plan
      // (UI pre-fills it; the AI agent omits it) — a silent 0 would freeze
      // produced_quantity at zero with no stock receipt.
      const bomOutputQty = Math.max(Number(wo.bom_output_quantity) || 1, 0);
      const expectedOutput = Math.round((Number(wo.quantity) || 0) * bomOutputQty * 10000) / 10000;
      const producedQty = Number(opts.producedQuantity) > 0
        ? Math.round(Number(opts.producedQuantity) * 10000) / 10000
        : expectedOutput;
      // Phase-78: fallback warehouse via typed RPC on desktop.
      let fallbackWh: string | null;
      if (isElectronPg()) {
        const r = await invokeMfgRpc('getFirstWarehouse');
        fallbackWh = r.success && r.rows?.[0]?.id ? String(r.rows[0].id) : null;
      } else {
        const whRes = await adapter.query('SELECT id FROM warehouses WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1', [companyId]);
        fallbackWh = whRes.success && whRes.rows?.[0]?.id ? String(whRes.rows[0].id) : null;
      }
      // Phase 4: explicit choice → saved order value → DEFAULT FG warehouse →
      // first warehouse. The default applies automatically to every completion.
      const { resolveDefaultWarehouse: resolveFgWh } = await import('@/core/utils/stockPolicy');
      const defaultFgWh = await resolveFgWh(companyId, 'fg', adapter);
      const outputWh = opts.outputWarehouseId || (wo.output_warehouse_id ? String(wo.output_warehouse_id) : null) || defaultFgWh || fallbackWh;

      // Phase-78: completion consumptions via typed RPC on desktop.
      let consRows: Array<Record<string, unknown>>;
      if (isElectronPg()) {
        const r = await invokeMfgRpc('getCompletionConsumptions', { id });
        if (!r.success) return { success: false, error: r.error };
        consRows = r.rows || [];
      } else {
        const consRes = await adapter.query(
          `SELECT c.id, c.material_id, c.planned_quantity, c.actual_quantity, c.unit_cost, c.actual_unit_cost
             FROM work_order_consumptions c WHERE c.work_order_id = $1::uuid`,
          [id]
        );
        if (!consRes.success) return { success: false, error: consRes.error };
        consRows = (consRes.rows || []) as Record<string, unknown>[];
      }
      // A completion with costs but zero output would post a phantom FG
      // value with no stock receipt — fail honestly instead.
      if (producedQty <= 0 && (productionCostsTotal > 0 || consRows.length > 0)) {
        return { success: false, error: 'كمية الإنتاج صفر — لا يمكن الإكمال بتكاليف دون إنتاج. أدخل الكمية المنتجة أولاً' };
      }
      // Human-readable reference for every stock movement below.
      const orderNumber = wo.order_number ? String(wo.order_number) : id;

      // Consumption DELTA vs what START already issued (planned quantities):
      //   delta > 0 → extra issue (out); delta < 0 → return surplus (in).
      // BEST PRACTICE — actual = planned unless the user overrode it:
      //   actual_quantity  defaults to planned_quantity when NULL
      //   actual_unit_cost defaults to unit_cost when NULL
      // The defaults are PERSISTED below so variance reports read real values
      // instead of mixed NULL/planned data.
      const statements: Array<{ sql: string; params?: unknown[] }> = [];
      let materialsCost = 0;
      // Phase-78: structured captures for the desktop booking handler.
      const actualsList: Array<{ id: string; actualQuantity: number; actualUnitCost: number }> = [];
      const varianceMoves: Array<{ materialId: string; warehouseId: string; delta: number; notes: string; fifoConsume: Array<{ layerId: string; qty: number }>; fifoRestore: { qty: number; unitCost: number; receivedDate: string; sourceRef: string } | null }> = [];

      // Phase 4: default source warehouse for variance moves (validated).
      const { resolveDefaultWarehouse: resolveDeltaWh } = await import('@/core/utils/stockPolicy');
      const deltaPreferredWh = await resolveDeltaWh(companyId, 'issue', adapter);

      // Phase 1: FIFO variance moves touch layers (consume on extra issue,
      // restore on surplus return). Other methods skip layer bookkeeping.
      const { getValuationMethod: getMethodDelta, allocateFifoOutflow, buildFifoConsumeStatements, buildFifoRestoreStatement } =
        await import('@/core/utils/valuation');
      const isFifoCompletion = (await getMethodDelta(companyId, adapter)) === 'fifo';

      for (const r of consRows) {
        const materialId = String(r.material_id);
        const planned = Number(r.planned_quantity) || 0;
        // Schema DEFAULT '0' means "not recorded" → fall back to planned.
        const actual = r.actual_quantity != null && r.actual_quantity !== '' && Number(r.actual_quantity) > 0 ? Number(r.actual_quantity) : planned;
        const unitCost = r.actual_unit_cost != null && r.actual_unit_cost !== '' && Number(r.actual_unit_cost) > 0 ? Number(r.actual_unit_cost) : (Number(r.unit_cost) || 0);
        materialsCost += actual * unitCost;
        // Persist the effective actuals (fill defaults once, at completion).
        // NOTE: actual_quantity/actual_unit_cost have DEFAULT '0' in the
        // schema, so 0 means "not entered" → treated as planned above.
        statements.push({
          sql: `UPDATE work_order_consumptions SET actual_quantity = $2::numeric, actual_unit_cost = $3::numeric, updated_at = NOW() WHERE id = $1::uuid`,
          params: [String(r.id), actual, unitCost],
        });
        actualsList.push({ id: String(r.id), actualQuantity: actual, actualUnitCost: unitCost });
        const delta = Math.round((actual - planned) * 10000) / 10000;
        if (delta === 0) continue;

        // Phase-78: delta warehouse via typed RPC on desktop.
        let whId: string | null;
        if (isElectronPg()) {
          const r = await invokeMfgRpc('resolveIssueWarehouse', { materialId, preferredWarehouseId: deltaPreferredWh ?? null, quantity: Math.abs(delta) });
          whId = (r.success && r.rows?.[0]?.warehouse_id ? String(r.rows[0].warehouse_id) : null) || fallbackWh;
        } else {
          const whRes2 = await adapter.query(
            `SELECT COALESCE(
               (SELECT warehouse_id FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid AND quantity >= $4::numeric LIMIT 1),
               (SELECT st.warehouse_id FROM stock st WHERE st.company_id = $1::uuid AND st.product_id = $2::uuid ORDER BY st.quantity DESC LIMIT 1)
             ) AS warehouse_id`,
            [companyId, materialId, deltaPreferredWh, Math.abs(delta)]
          );
          whId = whRes2.success && whRes2.rows?.[0]?.warehouse_id ? String(whRes2.rows[0].warehouse_id) : fallbackWh;
        }
        if (!whId) continue;
        const move: { materialId: string; warehouseId: string; delta: number; notes: string; fifoConsume: Array<{ layerId: string; qty: number }>; fifoRestore: { qty: number; unitCost: number; receivedDate: string; sourceRef: string } | null } = {
          materialId, warehouseId: whId, delta,
          notes: delta > 0 ? 'استهلاك فعلي إضافي' : 'إرجاع فائض خامات',
          fifoConsume: [], fifoRestore: null,
        };
        varianceMoves.push(move);

        statements.push({
          sql: `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
          params: [companyId, materialId, whId],
        });
        if (delta > 0) {
          statements.push({
            sql: `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_by) VALUES ($1::uuid, $2::uuid, $3::uuid, 'out', $4::numeric, $5, $6, $7)`,
            params: [companyId, materialId, whId, delta, orderNumber, 'استهلاك فعلي إضافي', opts.userId ?? null],
          });
          statements.push({
            sql: `UPDATE stock SET quantity = quantity - $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
            params: [delta, companyId, materialId, whId],
          });
          // Phase 1: FIFO extra issues consume oldest layers (same batch).
          if (isFifoCompletion) {
            const alloc = await allocateFifoOutflow(companyId, [{ productId: materialId, baseQty: delta }], adapter);
            if (alloc.success) {
              move.fifoConsume = alloc.consumptions.map((c) => ({ layerId: String(c.layerId), qty: Number(c.qty) || 0 }));
              for (const s of buildFifoConsumeStatements(companyId, alloc.consumptions)) {
                statements.push({ sql: s.sql, params: (s.params ?? []) as unknown[] });
              }
            }
          }
        } else {
          statements.push({
            sql: `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_by) VALUES ($1::uuid, $2::uuid, $3::uuid, 'in', $4::numeric, $5, $6, $7)`,
            params: [companyId, materialId, whId, -delta, orderNumber, 'إرجاع فائض خامات', opts.userId ?? null],
          });
          statements.push({
            sql: `UPDATE stock SET quantity = quantity + $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
            params: [-delta, companyId, materialId, whId],
          });
          // Phase 1: FIFO surplus returns re-enter as a layer at actual cost.
          if (isFifoCompletion) {
            const stmt = buildFifoRestoreStatement(companyId, {
              productId: materialId,
              warehouseId: whId,
              qty: -delta,
              unitCost,
              receivedDate: localToday(),
              sourceRef: orderNumber,
            });
            if (stmt) {
              statements.push({ sql: stmt.sql, params: (stmt.params ?? []) as unknown[] });
              move.fifoRestore = { qty: -delta, unitCost, receivedDate: localToday(), sourceRef: orderNumber };
            }
          }
        }
      }

      if (outputWh && producedQty > 0) {
        statements.push({
          sql: `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
          params: [companyId, String(wo.product_id ?? ''), outputWh],
        });
        statements.push({
          sql: `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_by) VALUES ($1::uuid, $2::uuid, $3::uuid, 'in', $4::numeric, $5, $6, $7)`,
          params: [companyId, String(wo.product_id ?? ''), outputWh, producedQty, orderNumber, 'توريد منتج تام الإنتاج', opts.userId ?? null],
        });
        statements.push({
          sql: `UPDATE stock SET quantity = quantity + $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
          params: [producedQty, companyId, String(wo.product_id ?? ''), outputWh],
        });
      }

      // Total production cost = materials + labor/energy/packaging/other.
      const materialsCostRounded = Math.round(materialsCost * 100) / 100;
      const totalCost = Math.round((materialsCost + productionCostsTotal) * 100) / 100;
      const wipPosted = Math.round((Number(wo.wip_materials_cost) || 0) * 100) / 100;

      // Unit cost = total production cost ÷ actual produced quantity.
      const unitCostNew = producedQty > 0 && totalCost > 0
        ? Math.round((totalCost / producedQty) * 10000) / 10000
        : 0;

      // Update the product cost with the MOVING WEIGHTED AVERAGE method
      // (IAS 2): blend the existing on-hand stock value with the new
      // production value instead of overwriting it. Stock is read BEFORE the
      // receipt statements execute (same transaction), so existingQty
      // excludes the quantity being received now.
      // Phase 1: standard-cost companies keep the FROZEN standard (a
      // production run never rewrites it); FIFO companies ALSO open a
      // finished-goods layer below so later sales consume real costs.
      // NOTE: buildFifoRestoreStatement is already bound above (delta block,
      // same function scope) — re-destructuring it would redeclare the const.
      const { getValuationMethod } = await import('@/core/utils/valuation');
      const mfgMethod = await getValuationMethod(companyId, adapter);
      let productCostUpdate: { productId: string; newCostPrice: number } | null = null;
      if (producedQty > 0 && totalCost > 0 && mfgMethod !== 'standard') {
        const prodId = String(wo.product_id ?? '');
        // Phase-78: stock qty + current cost via one typed read on desktop.
        let existingQty = 0;
        let oldCost = 0;
        if (isElectronPg()) {
          const r = await invokeMfgRpc('getProductStockAndCost', { productId: prodId });
          existingQty = Math.max(0, Number(r.success ? r.rows?.[0]?.q : 0) || 0);
          oldCost = Math.max(0, Number(r.success ? r.rows?.[0]?.cost_price : 0) || 0);
        } else {
          const stockRes = await adapter.query(
            `SELECT COALESCE(SUM(quantity), 0) AS q FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid`,
            [companyId, prodId]
          );
          const prodRes = await adapter.query(
            `SELECT cost_price FROM products WHERE id = $1::uuid AND company_id = $2::uuid`,
            [prodId, companyId]
          );
          existingQty = Math.max(0, Number(stockRes.rows?.[0]?.q) || 0);
          oldCost = Math.max(0, Number(prodRes.rows?.[0]?.cost_price) || 0);
        }
        const blended = existingQty + producedQty;
        const newCostPrice = blended > 0
          ? Math.round(((existingQty * oldCost + producedQty * unitCostNew) / blended) * 10000) / 10000
          : unitCostNew;
        productCostUpdate = { productId: prodId, newCostPrice };
        statements.push({
          sql: `UPDATE products SET cost_price = $1::numeric, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`,
          params: [newCostPrice, prodId, companyId],
        });
      }
      // Phase 1: FIFO finished-goods layer at the actual run cost so the
      // next sale consumes THIS run first-in-line, not an old average.
      let fgLayerMove: { productId: string; warehouseId: string; qty: number; unitCost: number; receivedDate: string; sourceRef: string } | null = null;
      if (producedQty > 0 && unitCostNew > 0 && mfgMethod === 'fifo' && outputWh) {
        const fgLayer = buildFifoRestoreStatement(companyId, {
          productId: String(wo.product_id ?? ''),
          warehouseId: outputWh,
          qty: producedQty,
          unitCost: unitCostNew,
          receivedDate: localToday(),
          sourceRef: orderNumber,
        });
        if (fgLayer) {
          statements.push({ sql: fgLayer.sql, params: (fgLayer.params ?? []) as unknown[] });
          fgLayerMove = { productId: String(wo.product_id ?? ''), warehouseId: outputWh, qty: producedQty, unitCost: unitCostNew, receivedDate: localToday(), sourceRef: orderNumber };
        }
      }

      // GL posting (same atomic transaction as stock movements).
      // WIP flow (orders started after migration 0007 — wipPosted > 0):
      //   DR finished-goods inventory — total production cost
      //   CR WIP (11302)              — material cost issued at START
      //   CR/DR raw inventory         — NET material variance per material
      //     (actual×actualUC − planned×plannedUC: quantity دلتا AND price
      //     دلتا; positive → extra cost relieved, negative → saving returned)
      //   CR 53xxx                    — labor/energy/packaging/other
      // Legacy flow (wipPosted = 0): each material's own inventory account
      // credited at actual cost — never the FG account being debited.
      // ── GL posting — إصلاح شامل للمبالغ والحسابات (IAS 2) ──
      let jeSpecComplete: { reference: string; description: string; date: string; totalAmount: number; entries: Array<{ accountId: string; debit: number; credit: number; memo?: string }> } | null = null;
      const shouldPost = totalCost > 0 || wipPosted > 0 || productionCostsTotal > 0;
      if (shouldPost) {
        const inventoryAccountId = await resolveFinishedGoodsAccountId(companyId, String(wo.product_id ?? ''));
        if (!inventoryAccountId) {
          return { success: false, error: 'حساب المخزون غير موجود — قم بتهيئة الحسابات الافتراضية في الإعدادات' };
        }
        const entries: Array<{ accountId: string; debit: number; credit: number; memo?: string }> = [];
        if (totalCost > 0) {
          entries.push({ accountId: inventoryAccountId, debit: totalCost, credit: 0, memo: `إنتاج تام - ${String(wo.order_number ?? '')} - ${producedQty} وحدة` });
        }
        if (wipPosted > 0) {
          const wipAccountId = await resolveWipAccountId(companyId);
          if (!wipAccountId) {
            return { success: false, error: `حساب بضاعة تحت التشغيل (${WIP_ACCOUNT_CODE}) غير موجود في شجرة الحسابات` };
          }
          entries.push({ accountId: wipAccountId, debit: 0, credit: wipPosted, memo: 'مواد خام مصروفة عند البدء — تسوية WIP' });
          // Net material variance per material account: actual×actualUC −
          // planned×plannedUC. Covers BOTH quantity دلتا and price دلتا
          // (same qty at a different unit cost). Positive → extra cost
          // relieved from raw inventory; negative → surplus/saving returned.
          for (const r of consRows) {
            const planned = Number(r.planned_quantity) || 0;
            const plannedUc = Number(r.unit_cost) || 0;
            const actual = r.actual_quantity != null && r.actual_quantity !== '' && Number(r.actual_quantity) > 0 ? Number(r.actual_quantity) : planned;
            const actualUc = r.actual_unit_cost != null && r.actual_unit_cost !== '' && Number(r.actual_unit_cost) > 0 ? Number(r.actual_unit_cost) : plannedUc;
            const netVar = Math.round((actual * actualUc - planned * plannedUc) * 100) / 100;
            if (netVar === 0) continue;
            const matAccId = await resolveInventoryAccountId(companyId, String(r.material_id));
            if (!matAccId) continue;
            if (netVar > 0) {
              entries.push({ accountId: matAccId, debit: 0, credit: netVar, memo: `فرق استهلاك - مادة ${String(r.material_id).slice(0, 8)}` });
            } else {
              entries.push({ accountId: matAccId, debit: -netVar, credit: 0, memo: `فرق توفير - مادة ${String(r.material_id).slice(0, 8)}` });
            }
          }
        } else if (materialsCostRounded > 0) {
          // Legacy flow (no WIP): relieve each material's own inventory
          // account at actual cost — never the FG account being debited.
          for (const r of consRows) {
            const planned = Number(r.planned_quantity) || 0;
            const plannedUc = Number(r.unit_cost) || 0;
            const actual = r.actual_quantity != null && r.actual_quantity !== '' && Number(r.actual_quantity) > 0 ? Number(r.actual_quantity) : planned;
            const actualUc = r.actual_unit_cost != null && r.actual_unit_cost !== '' && Number(r.actual_unit_cost) > 0 ? Number(r.actual_unit_cost) : plannedUc;
            const lineCost = Math.round(actual * actualUc * 100) / 100;
            if (lineCost === 0) continue;
            const matAccId = (await resolveInventoryAccountId(companyId, String(r.material_id))) || inventoryAccountId;
            entries.push({ accountId: matAccId, debit: 0, credit: lineCost, memo: `مواد خام مستهلكة - مادة ${String(r.material_id).slice(0, 8)} (مسار قديم — بلا WIP)` });
          }
        }
        for (const pc of productionCosts) {
          const accId = await resolveProductionCostAccount(companyId, pc.category);
          if (!accId) {
            return { success: false, error: `حساب تكاليف الإنتاج (${PRODUCTION_COST_ACCOUNT_CODES[pc.category]}) غير موجود في شجرة الحسابات` };
          }
          entries.push({ accountId: accId, debit: 0, credit: pc.amount, memo: pc.description || `تكلفة ${pc.category}` });
        }
        const totalDebits = Math.round(entries.reduce((s, e) => s + e.debit, 0) * 100) / 100;
        const totalCredits = Math.round(entries.reduce((s, e) => s + e.credit, 0) * 100) / 100;
        if (Math.abs(totalDebits - totalCredits) > 0.01) {
          return { success: false, error: `القيد غير متوازن: مدين ${totalDebits} ≠ دائن ${totalCredits} — راجع تكاليف الإنتاج والمواد` };
        }
        const balancedTotal = totalDebits;
        if (balancedTotal > 0) {
          jeSpecComplete = {
            reference: String(wo.order_number ?? id),
            description: `تكاليف إنتاج أمر التشغيل ${String(wo.order_number ?? '')} — إنتاج ${producedQty} وحدة`,
            date: localToday(),
            totalAmount: balancedTotal,
            entries,
          };
          statements.push(buildJournalEntryStatement(companyId, jeSpecComplete));
        }
      }

      statements.push({
        sql: `UPDATE work_orders SET status = 'completed', actual_end_date = CURRENT_DATE, produced_quantity = $3::numeric, total_cost = $4::numeric, wip_materials_cost = 0, output_warehouse_id = COALESCE($5::uuid, output_warehouse_id), updated_at = NOW()${opts.userId ? ', updated_by = $6::uuid' : ''} WHERE id = $1::uuid AND company_id = $2::uuid`,
        params: opts.userId
          ? [id, companyId, producedQty, totalCost, outputWh, opts.userId]
          : [id, companyId, producedQty, totalCost, outputWh],
      });

      // Phase-78: structured atomic completion on desktop.
      if (isElectronPg()) {
        const res = await invokeMfgRpc('completeWorkOrder', {
          id, orderNumber, userId: opts.userId ?? null,
          actuals: actualsList, varianceMoves,
          output: outputWh && producedQty > 0
            ? { productId: String(wo.product_id ?? ''), warehouseId: outputWh, quantity: producedQty }
            : null,
          productCostUpdate, fgLayer: fgLayerMove, je: jeSpecComplete,
          flip: { producedQuantity: producedQty, totalCost, outputWarehouseId: outputWh, userId: opts.userId ?? null },
        });
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: { producedQuantity: producedQty, totalCost, unitCost: unitCostNew, outputWarehouseId: outputWh } };
      }

      const result = await runTransaction(statements);
      if (!result.success) return { success: false, error: result.error };
      return {
        success: true,
        data: { producedQuantity: producedQty, totalCost, unitCost: unitCostNew, outputWarehouseId: outputWh },
      };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Cancel a work order — an action separate from the production flow.
   * Allowed from planned / in_progress only (completed orders cannot be
   * cancelled). When cancelling an in_progress order with `returnMaterials`
   * (default true), the quantities issued at START are returned to stock
   * atomically in the same transaction as the status change.
   */
  async cancelWorkOrder(
    id: string,
    companyId: string,
    opts: { returnMaterials?: boolean; userId?: string } = {},
  ): Promise<{ success: boolean; error?: string; data?: { returnedLines: number } }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };

      const adapter = await getDbAdapter();
      // Phase-79: snapshot + consumptions via typed RPCs on desktop.
      let woRow: Record<string, unknown>;
      if (isElectronPg()) {
        const r = await invokeMfgRpc('getWorkOrderById', { id });
        if (!r.success || !r.rows?.[0]) return { success: false, error: 'أمر التشغيل غير موجود' };
        woRow = r.rows[0] as Record<string, unknown>;
      } else {
        const woRes = await adapter.query(
          `SELECT w.status, w.wip_materials_cost, w.order_number FROM work_orders w WHERE w.id = $1::uuid AND w.company_id = $2::uuid AND w.deleted_at IS NULL LIMIT 1`,
          [id, companyId]
        );
        if (!woRes.success || !woRes.rows?.[0]) return { success: false, error: 'أمر التشغيل غير موجود' };
        woRow = woRes.rows[0] as Record<string, unknown>;
      }
      const status = String(woRow.status);
      const wipPosted = Math.round((Number(woRow.wip_materials_cost) || 0) * 100) / 100;
      const orderNumber = woRow.order_number ? String(woRow.order_number) : '';
      if (status === 'completed') {
        return { success: false, error: 'لا يمكن إلغاء أمر مكتمل — الإنتاج تم توريده للمخزون' };
      }
      if (status === 'cancelled') {
        return { success: false, error: 'الأمر ملغي بالفعل' };
      }
      // Phase 5: cancellation posts a WIP-reversal JE dated today — a closed
      // fiscal year locks it like every other posting path.
      const { assertAccountingPeriodOpen: assertFiscalCancel } = await import('@/modules/accounting/yearEnd');
      const fiscalCancelGate = await assertFiscalCancel(companyId, localToday(), adapter);
      if (!fiscalCancelGate.open) {
        return { success: false, error: `السنة المالية ${fiscalCancelGate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }

      const returnMaterials = opts.returnMaterials !== false && status === 'in_progress';
      const statements: Array<{ sql: string; params?: unknown[] }> = [];
      let returnedLines = 0;
      // Per-account material cost for the WIP reversal journal entry.
      const returnCostByAccount = new Map<string, number>();
      let returnCostRawTotal = 0;

      const returnRows: Array<{ materialId: string; warehouseId: string; quantity: number }> = [];
      if (returnMaterials) {
        // START issued each consumption's planned_quantity — return exactly that.
        let consRows: Array<Record<string, unknown>>;
        let fallbackWh: string | null;
        if (isElectronPg()) {
          const r = await invokeMfgRpc('getWorkOrderConsumptions', { id });
          if (!r.success) return { success: false, error: r.error };
          consRows = r.rows || [];
          const whR = await invokeMfgRpc('getFirstWarehouse');
          fallbackWh = whR.success && whR.rows?.[0]?.id ? String(whR.rows[0].id) : null;
        } else {
          const consRes = await adapter.query(
            `SELECT c.material_id, c.planned_quantity, c.unit_cost
                FROM work_order_consumptions c WHERE c.work_order_id = $1::uuid`,
            [id]
          );
          if (!consRes.success) return { success: false, error: consRes.error };
          consRows = (consRes.rows || []) as Array<Record<string, unknown>>;
          const whRes = await adapter.query('SELECT id FROM warehouses WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1', [companyId]);
          fallbackWh = whRes.success && whRes.rows?.[0]?.id ? String(whRes.rows[0].id) : null;
        }

        for (const r of consRows) {
          const materialId = String(r.material_id);
          const qty = Number(r.planned_quantity) || 0;
          if (qty <= 0) continue;
          // Phase-79: richest-stock warehouse via typed RPC on desktop.
          let whId: string | null;
          if (isElectronPg()) {
            const rr = await invokeMfgRpc('getRichestStockWarehouse', { materialId });
            whId = (rr.success && rr.rows?.[0]?.warehouse_id ? String(rr.rows[0].warehouse_id) : null) || fallbackWh;
          } else {
            const whRes2 = await adapter.query(
              `SELECT st.warehouse_id FROM stock st WHERE st.company_id = $1::uuid AND st.product_id = $2::uuid ORDER BY st.quantity DESC LIMIT 1`,
              [companyId, materialId]
            );
            whId = whRes2.success && whRes2.rows?.[0]?.warehouse_id ? String(whRes2.rows[0].warehouse_id) : fallbackWh;
          }
          if (!whId) continue;
          returnRows.push({ materialId, warehouseId: whId, quantity: qty });
          statements.push({
            sql: `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
            params: [companyId, materialId, whId],
          });
          statements.push({
            sql: `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_by) VALUES ($1::uuid, $2::uuid, $3::uuid, 'in', $4::numeric, $5, $6, $7)`,
            params: [companyId, materialId, whId, qty, orderNumber || id, 'إلغاء أمر تشغيل — إرجاع خامات', opts.userId ?? null],
          });
          statements.push({
            sql: `UPDATE stock SET quantity = quantity + $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
            params: [qty, companyId, materialId, whId],
          });
          returnedLines++;
          // Mirror of the START journal entry: cost returns to each
          // material's own inventory account.
          const cost = qty * (Number(r.unit_cost) || 0);
          if (cost > 0 && wipPosted > 0) {
            const accId = await resolveInventoryAccountId(companyId, materialId);
            if (accId) {
              returnCostByAccount.set(accId, (returnCostByAccount.get(accId) || 0) + cost);
              returnCostRawTotal += cost;
            }
          }
        }
      }

      // WIP settlement:
      //  - materials RETURNED  → DR inventory account(s), CR WIP (reversal)
      //  - materials NOT returned → DR 53501 production losses, CR WIP
      //    (consumed value is expensed — abnormal loss per IAS 2)
      let jeSpecCancel: { reference: string; description: string; date: string; totalAmount: number; entries: Array<{ accountId: string; debit: number; credit: number; memo?: string }> } | null = null;
      if (wipPosted > 0 && status === 'in_progress') {
        const wipAccountId = await resolveWipAccountId(companyId);
        if (!wipAccountId) {
          return { success: false, error: `حساب بضاعة تحت التشغيل (${WIP_ACCOUNT_CODE}) غير موجود في شجرة الحسابات` };
        }
        const entries: Array<{ accountId: string; debit: number; credit: number; memo?: string }> = [];
        if (returnMaterials && returnCostByAccount.size > 0) {
          const creditTotal = Math.round(returnCostRawTotal * 100) / 100;
          let debitTotal = 0;
          for (const [accId, amount] of returnCostByAccount) {
            const rounded = Math.round(amount * 100) / 100;
            entries.push({ accountId: accId, debit: rounded, credit: 0, memo: 'إرجاع خامات أمر تشغيل ملغي' });
            debitTotal += rounded;
          }
          // Absorb rounding difference on the first entry so DR ≡ CR exactly.
          const diff = Math.round((creditTotal - debitTotal) * 100) / 100;
          if (diff !== 0 && entries.length > 0) entries[0].debit = Math.round((entries[0].debit + diff) * 100) / 100;
          entries.push({ accountId: wipAccountId, debit: 0, credit: creditTotal, memo: `عكس قيد خامات - ${orderNumber || id}` });
        } else {
          const lossAccountId = await resolveProductionLossAccount(companyId);
          if (!lossAccountId) {
            return { success: false, error: `حساب خسائر أوامر التشغيل (${PRODUCTION_LOSS_ACCOUNT_CODE}) غير موجود في شجرة الحسابات` };
          }
          entries.push({ accountId: lossAccountId, debit: wipPosted, credit: 0, memo: `خامات مستهلكة لأمر ملغي - ${orderNumber || id}` });
          entries.push({ accountId: wipAccountId, debit: 0, credit: wipPosted, memo: `عكس قيد خامات - ${orderNumber || id}` });
        }
        jeSpecCancel = {
          reference: orderNumber || String(id),
          description: `إلغاء أمر التشغيل ${orderNumber} — تسوية بضاعة تحت التشغيل`.trim(),
          date: localToday(),
          totalAmount: wipPosted,
          entries,
        };
        statements.push(buildJournalEntryStatement(companyId, jeSpecCancel));
      }

      statements.push({
        sql: `UPDATE work_orders SET status = 'cancelled', wip_materials_cost = 0, updated_at = NOW()${opts.userId ? ', updated_by = $3::uuid' : ''} WHERE id = $1::uuid AND company_id = $2::uuid`,
        params: opts.userId ? [id, companyId, opts.userId] : [id, companyId],
      });

      // Phase-79: structured atomic cancellation on desktop.
      if (isElectronPg()) {
        const res = await invokeMfgRpc('cancelWorkOrder', {
          id, orderNumber, userId: opts.userId ?? null,
          returns: returnRows, je: jeSpecCancel,
        });
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: { returnedLines } };
      }

      const result = await runTransaction(statements);
      if (!result.success) return { success: false, error: result.error };
      return { success: true, data: { returnedLines } };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateWorkOrderStatus(id: string, companyId: string, status: WorkOrder['status'], _userId?: string, producedQuantity?: number, outputWarehouseId?: string, opts: { returnMaterials?: boolean } = {}): Promise<{ success: boolean; error?: string; data?: { producedQuantity?: number; totalCost?: number; unitCost?: number; outputWarehouseId?: string | null } }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const statusValidation = validateInput(workOrderStatusSchema, status);
      if (!statusValidation.success) return { success: false, error: statusValidation.error };
      if (_userId) {
        const uidValidation = validateInput(uuidSchema, _userId);
        if (!uidValidation.success) return { success: false, error: uidValidation.error };
      }
      // Unified flow for BOTH environments (Electron + PGlite):
      //   in_progress → startWorkOrder   (issues raw materials atomically)
      //   completed   → completeWorkOrder (FG receipt = batches × BOM output
      //                 + consumption deltas vs issued + cost rollup)
      //   cancelled   → cancelWorkOrder  (separate action; optional return of
      //                 issued materials atomically)
      // Only planned (reopen) stays as a plain update.
      if (status === 'in_progress') {
        const r = await manufacturingApi.startWorkOrder(id, companyId, _userId || undefined);
        return { success: r.success, error: r.error };
      }
      if (status === 'completed') {
        const r = await manufacturingApi.completeWorkOrder(id, companyId, {
          producedQuantity,
          outputWarehouseId: outputWarehouseId || null,
          userId: _userId || undefined,
        });
        return { success: r.success, error: r.error, data: r.data };
      }
      if (status === 'cancelled') {
        const r = await manufacturingApi.cancelWorkOrder(id, companyId, {
          returnMaterials: opts.returnMaterials,
          userId: _userId || undefined,
        });
        return { success: r.success, error: r.error };
      }

      // Reopen (cancelled → planned): reset the operational trail so the
      // order can start fresh — actual dates, WIP cost and recorded actuals
      // belong to the cancelled run, not the new one.
      {
        // Phase-76: typed reopen transaction on desktop.
        if (isElectronPg()) {
          const res = await invokeMfgRpc('reopenWorkOrder', { id, status, updatedBy: _userId || null });
          return { success: res.success, error: res.error };
        }
        const adapter = await getDbAdapter();
        // Header + actuals reset in ONE transaction, and the child statement is
        // company-scoped. It used to be a discarded follow-up: a reopened order
        // could keep the previous run's actual quantities, which the variance
        // report then reads as this run's consumption.
        // Separate statement ⇒ its own numbering: always $1 / $2.
        const tx: Array<{ sql: string; params?: unknown[] }> = [
          {
            sql: `UPDATE work_orders SET status = $1, actual_start_date = NULL, actual_end_date = NULL, wip_materials_cost = 0, updated_at = NOW()${_userId ? ', updated_by = $2' : ''} WHERE id = $${_userId ? 3 : 2} AND company_id = $${_userId ? 4 : 3} AND deleted_at IS NULL`,
            params: _userId ? [status, _userId, id, companyId] : [status, id, companyId],
          },
          {
            sql: 'UPDATE work_order_consumptions SET actual_quantity = 0, actual_unit_cost = 0 WHERE work_order_id = $1::uuid AND $2::uuid = (SELECT company_id FROM work_orders WHERE id = $1)',
            params: [id, companyId],
          },
        ];
        const txRes = await adapter.transaction(tx);
        return { success: txRes.success, error: txRes.error };
      }
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async batchUpdateConsumptions(consumptions: { id: string; actualQuantity: number; actualUnitCost: number; unitCost: number }[], companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      // Mandatory actuals: every consumption row must carry a finite
      // non-negative quantity/cost. Empty is rejected — the modal pre-fills
      // planned so COMPLETE is a correction-by-exception, not a silent
      // fallback. Programmatic callers (AI) may still use the planned
      // default via completeWorkOrder's own fallback.
      for (const c of consumptions) {
        if (!Number.isFinite(Number(c.actualQuantity)) || Number(c.actualQuantity) < 0) {
          return { success: false, error: 'actualQuantity must be a finite number ≥ 0' };
        }
        if (!Number.isFinite(Number(c.actualUnitCost)) || Number(c.actualUnitCost) < 0) {
          return { success: false, error: 'actualUnitCost must be a finite number ≥ 0' };
        }
      }
      if (isElectronPg()) {
        const result = await invokeMfgRpc('batchUpdateConsumptions', { consumptions });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      const queries: { sql: string; params: unknown[] }[] = [];
      for (const c of consumptions) {
        queries.push({
          sql: `UPDATE work_order_consumptions SET actual_quantity = $1, actual_unit_cost = $2 WHERE id = $3 AND work_order_id IN (SELECT id FROM work_orders WHERE company_id = $4)`,
          params: [c.actualQuantity, c.actualUnitCost, c.id, companyId],
        });
      }
      const result = await adapter.transaction(queries);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateConsumption(consumptionId: string, data: { actualQuantity?: number; actualUnitCost?: number }, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      if (!companyId) return { success: false, error: 'companyId is required' };
      if (isElectronPg()) {
        const result = await invokeMfgRpc('updateConsumption', {
          id: consumptionId,
          actualQuantity: data.actualQuantity,
          actualUnitCost: data.actualUnitCost,
        });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;
      if (data.actualQuantity !== undefined) { fields.push(`actual_quantity = $${idx++}`); values.push(data.actualQuantity); }
      if (data.actualUnitCost !== undefined) { fields.push(`actual_unit_cost = $${idx++}`); values.push(data.actualUnitCost); }
      if (fields.length === 0) return { success: true };
      values.push(consumptionId, companyId);
      const sql = `UPDATE work_order_consumptions SET ${fields.join(', ')} WHERE id = $${idx} AND work_order_id IN (SELECT id FROM work_orders WHERE company_id = $${idx + 1})`;
      const result = await adapter.query(sql, values);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getManufacturingKpis(companyId: string): Promise<{ success: boolean; data?: { totalWorkOrders: number; activeOrders: number; completedOrders: number; totalProductionCost: number }; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const sql = `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'in_progress' OR status = 'planned')::int AS active,
                COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                COALESCE(SUM(total_cost) FILTER (WHERE status = 'completed'), 0) AS total_cost
           FROM work_orders WHERE company_id = $1`;
      if (isElectronPg()) {
        const result = await invokeMfgRpc('getManufacturingKpis');
        if (!result.success) return { success: false, error: result.error };
        const row = result.rows?.[0];
        return {
          success: true,
          data: {
            totalWorkOrders: Number(row?.total || 0),
            activeOrders: Number(row?.active || 0),
            completedOrders: Number(row?.completed || 0),
            totalProductionCost: Number(row?.total_cost || 0),
          },
        };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(sql, [companyId]);
      const row = result.rows?.[0];
      return {
        success: true,
        data: {
          totalWorkOrders: Number(row?.total || 0),
          activeOrders: Number(row?.active || 0),
          completedOrders: Number(row?.completed || 0),
          totalProductionCost: Number(row?.total_cost || 0),
        },
      };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Paginated ────────────────────────────────────────────────────────────
  async getBomsPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    filters?: { search?: string; isActive?: boolean }
  ): Promise<PaginatedQueryResult<BOM>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokeMfgRpc('getBomsPaginated', {
          page: p,
          pageSize: ps,
          search: filters?.search || null,
          isActive: filters?.isActive,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total } = splitPagedRpcRows(result.rows);
        const items = rows.map((r) => mapBomRow(r, true));

        return { success: true, data: paginatedResult(items, total, p, ps) };
      }
      const adapter = await getDbAdapter();

      const conditions: string[] = ['b.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.search) {
        params.push(`%${filters.search}%`);
        conditions.push(`(p.name_ar ILIKE $${params.length} OR b.version ILIKE $${params.length})`);
      }
      if (filters?.isActive !== undefined) {
        params.push(filters.isActive);
        conditions.push(`b.is_active = $${params.length}`);
      }
      const where = conditions.join(' AND ');

      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM boms b LEFT JOIN products p ON b.product_id = p.id WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps);
      params.push(offset);
      const dataResult = await adapter.query(
        `SELECT b.*, COALESCE(p.name_ar, p.name_en) as product_name,
                (SELECT COUNT(*)::int FROM bom_lines bl WHERE bl.bom_id = b.id) AS lines_count
           FROM boms b LEFT JOIN products p ON b.product_id = p.id WHERE ${where} ORDER BY b.version DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );
      const rows = (dataResult.rows || []).map((r: Record<string, unknown>) => mapBomRow(r, true));
      return { success: true, data: paginatedResult(rows, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getWorkOrdersPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    // Phase-44: orderNumber is a server-side ILIKE pass (WO-… document
    // numbers are ASCII), so AI/resolver number lookups reach rows beyond
    // the newest-200 window — mirroring quotations/invoices.
    filters?: { status?: string; includeDeleted?: boolean; orderNumber?: string }
  ): Promise<PaginatedQueryResult<WorkOrder>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokeMfgRpc('getWorkOrdersPaginated', {
          page: p,
          pageSize: ps,
          status: filters?.status || null,
          includeDeleted: filters?.includeDeleted === true,
          orderNumber: filters?.orderNumber || null,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total } = splitPagedRpcRows(result.rows);
        const items = rows.map((r) => mapWorkOrderRow(r));
        return { success: true, data: paginatedResult(items, total, p, ps) };
      }
      const adapter = await getDbAdapter();

      const conditions: string[] = ['w.company_id = $1'];
      const params: unknown[] = [companyId];
      // Soft delete (0018): hide deleted work orders unless explicitly requested.
      if (!filters?.includeDeleted) conditions.push('w.deleted_at IS NULL');
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`w.status = $${params.length}`);
      }
      if (filters?.orderNumber) {
        params.push(`%${filters.orderNumber}%`);
        conditions.push(`w.order_number ILIKE $${params.length}`);
      }
      const where = conditions.join(' AND ');

      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM work_orders w WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps);
      params.push(offset);
      const dataResult = await adapter.query(
        `SELECT w.*, p.name_ar as product_name, e.full_name as supervisor_name FROM work_orders w LEFT JOIN products p ON w.product_id = p.id LEFT JOIN employees e ON w.supervisor_id = e.id WHERE ${where} ORDER BY w.order_number DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );
      const rows = (dataResult.rows || []).map((r: Record<string, unknown>) => mapWorkOrderRow(r));
      return { success: true, data: paginatedResult(rows, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },
};

/**
 * Compose a multi-row INSERT as a statement so callers that need atomicity can
 * ship it inside adapter.transaction() instead of firing it on its own.
 */
function buildInsertStatement(table: string, columns: string[], rows: unknown[][]): { sql: string; params: unknown[] } | null {
  if (rows.length === 0) return null;
  const colCount = columns.length;
  const placeholders = rows.map((_, ri) => {
    const base = ri * colCount;
    return `(${Array.from({ length: colCount }, (_, ci) => `$${base + ci + 1}`).join(',')})`;
  }).join(',');
  return { sql: `INSERT INTO ${table} (${columns.join(',')}) VALUES ${placeholders}`, params: rows.flat() };
}

/**
 * Lot/batch number: today's local date + daily sequential suffix,
 * e.g. 20260827-001. Collision-safe via existence check + retry.
 */
async function generateBatchNumber(companyId: string): Promise<string> {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  // Phase-76: count + existence probes via typed RPCs on desktop (same
  // sequence logic; lookup failure degrades to seq=1 like the raw path).
  if (isElectronPg()) {
    const countRes = await invokeMfgRpc('countWorkOrderBatches', { prefix: ymd });
    const seq = Number(countRes.success ? (countRes.rows?.[0]?.n ?? 0) : 0) + 1;
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = `${ymd}-${String(seq + attempt).padStart(3, '0')}`;
      const exists = await invokeMfgRpc('workOrderBatchExists', { batchNumber: candidate });
      if (!exists.success || !exists.rows?.length) return candidate;
    }
    return `${ymd}-${String(Date.now()).slice(-6)}`;
  }
  const adapter = await getDbAdapter();
  const countRes = await adapter.query(
    `SELECT COUNT(*)::int AS n FROM work_orders WHERE company_id = $1::uuid AND batch_number LIKE $2`,
    [companyId, `${ymd}%`]
  );
  const seq = Number(countRes.rows?.[0]?.n ?? 0) + 1;
  const trySeq = async (attempt: number): Promise<string | null> => {
    if (attempt >= 10) return null;
    const candidate = `${ymd}-${String(seq + attempt).padStart(3, '0')}`;
    const exists = await adapter.query(
      `SELECT 1 FROM work_orders WHERE company_id = $1::uuid AND batch_number = $2 LIMIT 1`,
      [companyId, candidate]
    );
    return exists.rows?.length ? trySeq(attempt + 1) : candidate;
  };
  return (await trySeq(0)) ?? `${ymd}-${String(Date.now()).slice(-6)}`;
}

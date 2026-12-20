import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { splitPagedRpcRows } from '@/core/utils/pagedRpc';
import { mapRows, toDateString } from '@/core/utils/mapPgRow';
import { localToday } from '@/core/utils/date';
import { safeUserId } from '@/core/utils/userIdValidator';
import { z } from 'zod';
import { validateInput, idCompanySchema, companyIdSchema, uuidSchema, createProductSchema, createProductUnitSchema, updateProductUnitSchema, createWarehouseSchema, createStockTransferSchema, createStockAdjustmentSchema, createInventoryTransactionSchema, createInventoryTransactionsSchema, createProductCategorySchema } from '@/core/utils/validation';
import { clampPageArgs, paginatedResult, type PaginatedQueryResult } from '@/core/utils/pagination';
import type { Product, ProductUnit, Warehouse, Stock, StockItem, StockTransfer, InventoryTransaction, StockAdjustment, ProductCategory } from './types';

// Typed RPC bridge for Inventory product-units. In Electron the renderer
// sends a structured payload and the main process derives `company_id`
// from the authenticated session. Fallback (PGlite / e2e) uses
// `adapter.query` with explicit `company_id = $N` filters.
type RpcEnvelope = { success: boolean; rows?: Record<string, unknown>[]; error?: string };

async function invokeInventoryRpc(method: string, payload: Record<string, unknown> = {}): Promise<RpcEnvelope> {
  const inventory = (typeof window !== 'undefined' && (window as unknown as { electronDB?: { inventory?: Record<string, ((p: Record<string, unknown>) => Promise<RpcEnvelope>) | undefined> } }).electronDB?.inventory) || undefined;
  const fn = inventory?.[method];
  if (!fn) return { success: false, error: 'RPC unavailable' };
  try {
    return await fn.call(inventory, payload);
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function mapProductUnitRow(row: Record<string, unknown>): ProductUnit {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    productId: String(row.product_id),
    unitId: String(row.unit_id),
    unitName: row.unit_name ? String(row.unit_name) : (row.unit_name_en ? String(row.unit_name_en) : (row.unit_code ? String(row.unit_code) : undefined)),
    unitCode: row.unit_code ? String(row.unit_code) : undefined,
    factor: Number(row.factor) || 1,
    salePrice: Number(row.sale_price) || 0,
    purchasePrice: Number(row.purchase_price) || 0,
    barcode: row.barcode ? String(row.barcode) : undefined,
    isBase: row.is_base === true || row.is_base === 'true' || row.is_base === 1,
    isDefaultSale: row.is_default_sale === true || row.is_default_sale === 'true' || row.is_default_sale === 1,
    isDefaultPurchase: row.is_default_purchase === true || row.is_default_purchase === 'true' || row.is_default_purchase === 1,
  };
}

const PRODUCT_UNITS_SELECT = `SELECT pu.*,
  u.name_ar AS unit_name, u.name_en AS unit_name_en, u.code AS unit_code
  FROM product_units pu JOIN units u ON u.id = pu.unit_id`;

/** Phase-80: standard-cost follow-up write; returns a warning string or null. */
async function persistStandardCost(productId: string, companyId: string, standardCost: unknown): Promise<string | null> {
  if (isElectronPg()) {
    const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
    if (!surface?.setProductStandardCost) return 'تعذّر حفظ التكلفة المعيارية: RPC unavailable';
    const res = await surface.setProductStandardCost({ id: productId, standardCost: Number(standardCost) });
    return res.success ? null : `تعذّر حفظ التكلفة المعيارية: ${res.error || 'سبب غير معروف'}`;
  }
  const adapter = await getDbAdapter();
  const costRes = await adapter.query(
    `UPDATE products SET standard_cost = $1::numeric, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`,
    [standardCost, productId, companyId]
  );
  return costRes.success ? null : `تعذّر حفظ التكلفة المعيارية: ${costRes.error || 'سبب غير معروف'}`;
}

export const inventoryApi = {
  // ─── Products ─────────────────────────────────────────────────────────────
  /**
   * @deprecated Use getProductsPaginated or getProductsForSelect (paginated, server-filtered)
   * Fetching ALL products with heavy json_agg per row is deprecated for dropdowns.
   * Kept for backward compat (ProductsPage paginated already migrated, but legacy callers remain).
   */
  async getProducts(companyId: string, ownedByUserId?: string): Promise<{ success: boolean; data?: Product[]; error?: string }> {
    try {
      if (typeof console !== 'undefined' && console.warn) console.warn('[DEPRECATED] inventoryApi.getProducts — use getProductsPaginated or getProductsForSelect (limit 25, server search)');
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const adapter = await getDbAdapter();
      const result = await adapter.getProducts(companyId);
      let rows = mapRows<Product>(result.data);
      if (ownedByUserId) {
        rows = rows.filter((r) => (r as unknown as { createdBy?: string }).createdBy === ownedByUserId || !(r as unknown as { createdBy?: string }).createdBy);
      }
      return { success: result.success, data: rows, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Lightweight fetch for dropdowns (ProductSelect) — no heavy json_agg.
   * Only id, code, name_ar/en, barcode, sku, unit, product_type_id, sale_price,
   * cost_price, is_active. Server-filtered ILIKE with limit 25 — indexed on
   * company_id + ILIKE trigram (pg_trgm) if available, else sequential scan on 25 rows is cheap.
   */
  async getProductsForSelect(
    companyId: string,
    filters?: { search?: string; isActive?: boolean; productTypeId?: string; limit?: number }
  ): Promise<{ success: boolean; data?: Product[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const adapter = await getDbAdapter();
      const limit = Math.min(Math.max(filters?.limit ?? 25, 1), 100);
      // Phase-80: typed select-list read on desktop.
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.getProductsForSelect) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getProductsForSelect({
          search: filters?.search, isActive: filters?.isActive,
          productTypeId: filters?.productTypeId, limit,
        });
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapRows<Product>(res.rows || []) };
      }
      const conditions: string[] = ['p.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.isActive !== undefined) {
        params.push(filters.isActive);
        conditions.push(`p.is_active = $${params.length}`);
      }
      if (filters?.productTypeId) {
        params.push(filters.productTypeId);
        conditions.push(`p.product_type_id = $${params.length}`);
      }
      if (filters?.search) {
        const s = String(filters.search).trim();
        if (s) {
          params.push(`%${s}%`);
          // ILIKE is case-insensitive and handles Arabic without case; indexed via pg_trgm if enabled.
          conditions.push(`(p.name_ar ILIKE $${params.length} OR p.name_en ILIKE $${params.length} OR p.code ILIKE $${params.length} OR p.barcode ILIKE $${params.length} OR p.sku ILIKE $${params.length})`);
        }
      }
      const where = conditions.join(' AND ');
      params.push(limit);
      const result = await adapter.query(
        `SELECT p.id, p.company_id, p.code, p.name_ar, p.name_en, p.barcode, p.sku, p.unit,
                p.product_type_id, p.category_id, p.is_active, p.sale_price, p.cost_price, p.standard_cost
           FROM products p
          WHERE ${where}
          ORDER BY p.code, p.name_ar
          LIMIT $${params.length}`,
        params
      );
      if (!result.success) return { success: false, error: result.error };
      return { success: true, data: mapRows<Product>(result.rows || []) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getProductsPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    filters?: { search?: string; isActive?: boolean; productTypeId?: string }
  ): Promise<PaginatedQueryResult<Product>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getProductsPaginated({ page: p, pageSize: ps, ...{ search: filters?.search, isActive: filters?.isActive, productTypeId: filters?.productTypeId } });
        if (!res.success) return { success: false, error: res.error };
        const { rows, total } = splitPagedRpcRows(res.rows);
        const paged = mapRows<Product>(rows);
        return { success: true, data: paginatedResult(paged, total, p, ps) };
      }

      const adapter = await getDbAdapter();

      const conditions: string[] = ['p.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.isActive !== undefined) {
        params.push(filters.isActive);
        conditions.push(`p.is_active = $${params.length}`);
      }
      if (filters?.productTypeId) {
        params.push(filters.productTypeId);
        conditions.push(`p.product_type_id = $${params.length}`);
      }
      if (filters?.search) {
        params.push(`%${filters.search}%`);
        conditions.push(`(p.name_ar ILIKE $${params.length} OR p.name_en ILIKE $${params.length} OR p.code ILIKE $${params.length} OR p.barcode ILIKE $${params.length} OR p.sku ILIKE $${params.length})`);
      }
      const where = conditions.join(' AND ');

      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM products p WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps);
      params.push(offset);
      const limitIdx = params.length - 1;
      const offsetIdx = params.length;

      const dataResult = await adapter.query(
        `SELECT p.*, pt.name_ar AS product_type_name,
                u.name_ar AS unit_name, u.code AS unit_code,
                COALESCE(
                  (SELECT json_agg(ppc.category_id)
                   FROM product_product_categories ppc
                   WHERE ppc.product_id = p.id), '[]'::json
                ) AS category_ids,
                COALESCE(
                  (SELECT json_agg(jsonb_build_object('id', pc.id, 'name', pc.name) ORDER BY pc.name)
                   FROM product_product_categories ppc
                   JOIN product_categories pc ON pc.id = ppc.category_id
                   WHERE ppc.product_id = p.id), '[]'::json
                ) AS category_names
           FROM products p
            LEFT JOIN product_types pt ON pt.id = p.product_type_id
            LEFT JOIN units u ON (u.name_ar = p.unit OR u.code = p.unit) AND u.company_id = p.company_id
          WHERE ${where}
          ORDER BY p.code, p.name_ar
          LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };

      const items = mapRows<Product>(dataResult.rows || []);
      return { success: true, data: paginatedResult(items, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createProduct(data: Omit<Product, 'id'>, _createdBy?: string): Promise<{ success: boolean; id?: string; error?: string; warning?: string; openingStockPosted?: boolean }> {
    try {
    const validation = validateInput(createProductSchema, data);
    if (!validation.success) return { success: false, error: validation.error };
    const adapter = await getDbAdapter();
    const payload = { ...data, createdBy: _createdBy ?? data.createdBy, updatedBy: _createdBy ?? data.updatedBy };
    const created = await adapter.createProduct(payload);
    if (!created.success || !created.id) return { success: false, error: created.error };
    const productId = String(created.id);
    // A created row is a fact; the follow-up steps are NOT. Each one used to
    // fire-and-forget, so a failure in the m2m link, the standard cost, the
    // base unit or — worst — the opening-stock journal entry disappeared while
    // the caller was told everything worked. Partial success is now reported
    // as `warning` (additive: callers that ignore it behave exactly as before).
    const warnings: string[] = [];
    if (created.warning) warnings.push(created.warning);
    // Phase 1: the typed-RPC create path has a fixed column list without
    // standard_cost — persist it with a follow-up UPDATE on all transports.
    if (data.standardCost !== undefined && data.standardCost !== null) {
      const costWarning = await persistStandardCost(productId, data.companyId, data.standardCost);
      if (costWarning) warnings.push(costWarning);
    }
    // Every product owns at least its base unit row (migration 0021
    // backfills history; this covers newly created products).
    const baseUnit = await inventoryApi.ensureBaseProductUnit(productId, data.companyId);
    if (!baseUnit.success) warnings.push(`تعذّر إنشاء الوحدة الأساسية: ${baseUnit.error || 'سبب غير معروف'}`);
    // Opening stock: movement + stock row + balanced JE (Dr Inventory / Cr Opening Equity)
    const openingQty = Number(data.openingStockQty) || 0;
    let openingStockPosted = false;
    if (productId && openingQty > 0 && !data.openingStockPosted) {
      const { postProductStockOpening } = await import('@/core/utils/openingBalance');
      const opened = await postProductStockOpening(data.companyId, {
        productId,
        productName: `${data.code} - ${data.nameAr}`,
        quantity: openingQty,
        warehouseId: data.openingWarehouseId || null,
        costPrice: Number(data.costPrice) || 0,
        // User-supplied opening date; omitted → entry date (today).
        openingDate: data.openingDate,
      });
      // An explicit fact, not an assumption: callers must never claim the
      // opening stock was posted because a warehouse id was merely supplied.
      openingStockPosted = !!opened && opened.success === true;
      if (!openingStockPosted) {
        warnings.push(`تعذّر ترحيل المخزون الافتتاحي: ${(opened && opened.error) || 'لم يكتمل الترحيل'}`);
      }
    } else if (data.openingStockPosted === true) {
      openingStockPosted = true; // the caller states it was already posted
    }
    if (warnings.length > 0) {
      return { success: true, id: productId, warning: warnings.join(' | '), openingStockPosted };
    }
    return { success: true, id: productId, openingStockPosted };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateProduct(id: string, companyId: string, _updatedBy?: string, data: Partial<Product> = {}): Promise<{ success: boolean; error?: string; warning?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Phase-82: structured update on desktop (header first, then
      // savepoint-guarded m2m/sync steps; warnings mapped identically).
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.updateProduct) return { success: false, error: 'RPC unavailable' };
        const sync: Record<string, unknown> = {};
        if (data.salePrice !== undefined) sync.salePrice = data.salePrice;
        if (data.costPrice !== undefined) sync.costPrice = data.costPrice;
        const res = await surface.updateProduct({
          id,
          updatedBy: safeUserId(_updatedBy ?? data.updatedBy),
          header: {
            nameAr: data.nameAr, nameEn: data.nameEn, code: data.code, barcode: data.barcode, sku: data.sku,
            unit: data.unit, costPrice: data.costPrice, salePrice: data.salePrice, isActive: data.isActive,
            image: data.image, minStock: data.minStock, maxStock: data.maxStock, reorderPoint: data.reorderPoint,
            categoryId: data.categoryId ?? null, productTypeId: data.productTypeId ?? null, standardCost: data.standardCost ?? null,
          },
          categoryIds: data.categoryIds !== undefined ? data.categoryIds : null,
          sync: sync.salePrice !== undefined || sync.costPrice !== undefined ? sync : null,
        });
        if (!res.success) return { success: false, error: res.error };
        const w = (res.rows?.[0]?.warnings as string[] | undefined) || [];
        return w.length > 0 ? { success: true, warning: w.join(' | ') } : { success: true };
      }
      const adapter = await getDbAdapter();
      // The product row is written FIRST. The previous order replaced the m2m
      // category links before this statement, and neither result was checked —
      // so a failed edit (e.g. a duplicate code) left the product's categories
      // already swapped, and a failed re-insert left it with NO categories,
      // while the caller was told the plain outcome of the last statement.
      const updated = await adapter.query(
        `UPDATE products SET name_ar = $1, name_en = $2, code = $3, barcode = $4, sku = $5, unit = $6, cost_price = $7, sale_price = $8, is_active = $9, image = $10, min_stock = $11, max_stock = $12, reorder_point = $13, category_id = $14, product_type_id = $15, standard_cost = COALESCE($16::numeric, standard_cost), updated_by = $17, updated_at = NOW() WHERE id = $18 AND company_id = $19`,
        [data.nameAr, data.nameEn, data.code, data.barcode, data.sku, data.unit, data.costPrice, data.salePrice, data.isActive, data.image, data.minStock, data.maxStock, data.reorderPoint, data.categoryId ?? null, data.productTypeId ?? null, data.standardCost ?? null, _updatedBy ?? data.updatedBy ?? null, id, companyId]
      );
      if (!updated.success) return { success: false, error: updated.error };

      const warnings: string[] = [];

      // Replace the m2m links only after the row is saved, and report a
      // failure instead of losing the links silently.
      if (data.categoryIds !== undefined) {
        const del = await adapter.query(
          'DELETE FROM product_product_categories WHERE product_id = $1 AND $2 = (SELECT company_id FROM products WHERE id = $1)',
          [id, companyId]
        );
        if (!del.success) {
          warnings.push(`تعذّر تحديث التصنيفات: ${del.error || 'سبب غير معروف'}`);
        } else if (data.categoryIds.length > 0) {
          const catValues = data.categoryIds.map((_: string, i: number) => `($${i * 2 + 1}, $${i * 2 + 2})`).join(', ');
          const catParams = data.categoryIds.flatMap((cid: string) => [id, cid]);
          const ins = await adapter.query(
            `INSERT INTO product_product_categories (product_id, category_id) VALUES ${catValues} ON CONFLICT DO NOTHING`,
            catParams
          );
          if (!ins.success) warnings.push(`تعذّر ربط التصنيفات: ${ins.error || 'سبب غير معروف'}`);
        }
      }

      // The base unit row mirrors the product card prices by definition.
      if (data.costPrice !== undefined || data.salePrice !== undefined) {
        const syncFields: string[] = [];
        const syncParams: unknown[] = [];
        let sIdx = 1;
        if (data.salePrice !== undefined) { syncFields.push(`sale_price = $${sIdx++}::numeric`); syncParams.push(data.salePrice); }
        if (data.costPrice !== undefined) { syncFields.push(`purchase_price = $${sIdx++}::numeric`); syncParams.push(data.costPrice); }
        syncFields.push('updated_at = NOW()');
        syncParams.push(id);
        syncParams.push(companyId);
        const sync = await adapter.query(
          `UPDATE product_units SET ${syncFields.join(', ')} WHERE product_id = $${sIdx++}::uuid AND company_id = $${sIdx}::uuid AND is_base`,
          syncParams
        );
        // A stale base-unit price means the card and the costing basis
        // disagree — reported, not swallowed.
        if (!sync.success) warnings.push(`تعذّر مزامنة أسعار الوحدة الأساسية: ${sync.error || 'سبب غير معروف'}`);
      }

      if (warnings.length > 0) return { success: true, warning: warnings.join(' | ') };
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteProduct(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        return surface.deleteProduct({ id });
      }

      const adapter = await getDbAdapter();
      // The product FKs on the document-line tables are ON DELETE CASCADE (owner
      // decision), so without this guard deleting a product would silently strip
      // its lines out of invoices whose headers keep the old totals. Refuse and
      // point at deactivation instead — the same rule the project applies to
      // accounts with journal entries and employees with history.
      const refs = await adapter.query<{ source: string; count: number }>(
        `SELECT source, count(*)::int AS count FROM (
           SELECT 'sales_invoice_lines' AS source FROM sales_invoice_lines WHERE product_id = $1::uuid
           UNION ALL SELECT 'quotation_lines' FROM quotation_lines WHERE product_id = $1::uuid
           UNION ALL SELECT 'sales_return_lines' FROM sales_return_lines WHERE product_id = $1::uuid
           UNION ALL SELECT 'purchase_invoice_lines' FROM purchase_invoice_lines WHERE product_id = $1::uuid
           UNION ALL SELECT 'purchase_order_lines' FROM purchase_order_lines WHERE product_id = $1::uuid
           UNION ALL SELECT 'purchase_return_lines' FROM purchase_return_lines WHERE product_id = $1::uuid
           UNION ALL SELECT 'work_orders' FROM work_orders WHERE product_id = $1::uuid AND company_id = $2::uuid
         ) t GROUP BY source HAVING count(*) > 0 ORDER BY source`,
        [id, companyId]
      );      if (!refs.success) return { success: false, error: refs.error };
      const rows = refs.rows ?? [];
      if (rows.length > 0) {
        const detail = rows.map((r) => `${r.source}: ${r.count}`).join('، ');
        return {
          success: false,
          error: `لا يمكن حذف الصنف لأنه مستخدم في مستندات قائمة (${detail}). عطّل الصنف بدلاً من حذفه.`,
        };
      }
      return adapter.query('DELETE FROM products WHERE id = $1 AND company_id = $2', [id, companyId]);
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Product Units (Multi-unit) ─────────────────────────────────────────
  async getProductUnits(productId: string, companyId: string): Promise<{ success: boolean; data?: ProductUnit[]; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id: productId, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokeInventoryRpc('getProductUnits', { productId });
        if (!result.success) return { success: false, error: result.error };
        return { success: true, data: (result.rows || []).map(mapProductUnitRow) };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `${PRODUCT_UNITS_SELECT} WHERE pu.product_id = $1::uuid AND pu.company_id = $2::uuid ORDER BY pu.is_base DESC, pu.factor`,
        [productId, companyId]
      );
      if (!result.success) return { success: false, error: result.error };
      return { success: true, data: (result.rows || []).map((r) => mapProductUnitRow(r as Record<string, unknown>)) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Ensure the product has at least its base unit row (idempotent).
   * Called after product creation and lazily before unit reads so legacy
   * products (created before migration 0021 backfill gaps) self-heal.
   */
  async ensureBaseProductUnit(productId: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id: productId, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokeInventoryRpc('ensureBaseProductUnit', { productId });
        return result.success ? { success: true } : { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `INSERT INTO product_units (company_id, product_id, unit_id, factor, sale_price, purchase_price, is_base, is_default_sale, is_default_purchase)
         SELECT p.company_id, p.id, u.id, 1, COALESCE(p.sale_price, 0), COALESCE(p.cost_price, 0), true, true, true
           FROM products p
           JOIN units u ON u.company_id = p.company_id AND (u.name_ar = p.unit OR u.code = p.unit OR u.name_en = p.unit)
          WHERE p.id = $1::uuid AND p.company_id = $2::uuid
            AND NOT EXISTS (SELECT 1 FROM product_units pu WHERE pu.product_id = p.id)`,
        [productId, companyId]
      );
      return result.success ? { success: true } : { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createProductUnit(data: Omit<ProductUnit, 'id'>, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createProductUnitSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      if (isElectronPg()) {
        const result = await invokeInventoryRpc('createProductUnit', { ...data });
        if (!result.success || !result.rows?.[0]) return { success: false, error: result.error };
        return { success: true, id: String((result.rows[0] as Record<string, unknown>).id) };
      }
      const adapter = await getDbAdapter();
      const v = validation.data;
      // Partial unique indexes (one base / default-sale / default-purchase
      // per product) mean the siblings MUST be cleared in the same transaction
      // as the insert. As separate statements they raced the index check, and a
      // failed insert left the product with no default sale unit at all.
      const stmts: Array<{ sql: string; params?: unknown[] }> = [];
      if (v.isBase) stmts.push({ sql: 'UPDATE product_units SET is_base = false WHERE product_id = $1::uuid AND company_id = $2::uuid', params: [v.productId, v.companyId] });
      if (v.isDefaultSale) stmts.push({ sql: 'UPDATE product_units SET is_default_sale = false WHERE product_id = $1::uuid AND company_id = $2::uuid', params: [v.productId, v.companyId] });
      if (v.isDefaultPurchase) stmts.push({ sql: 'UPDATE product_units SET is_default_purchase = false WHERE product_id = $1::uuid AND company_id = $2::uuid', params: [v.productId, v.companyId] });
      stmts.push({
        sql: `INSERT INTO product_units (company_id, product_id, unit_id, factor, sale_price, purchase_price, barcode, is_base, is_default_sale, is_default_purchase)
          VALUES ($1::uuid, $2::uuid, $3::uuid, $4::numeric, $5::numeric, $6::numeric, $7, $8, $9, $10) RETURNING id`,
        params: [v.companyId, v.productId, v.unitId, v.factor, v.salePrice ?? 0, v.purchasePrice ?? 0, v.barcode ?? null, v.isBase ?? false, v.isDefaultSale ?? false, v.isDefaultPurchase ?? false],
      });
      const tx = await adapter.transaction(stmts);
      const last = tx.results?.[stmts.length - 1];
      if (!tx.success || !last?.rows?.[0]) return { success: false, error: tx.error || last?.error };
      return { success: true, id: String((last.rows[0] as Record<string, unknown>).id) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateProductUnit(id: string, companyId: string, data: Partial<Omit<ProductUnit, 'id' | 'companyId' | 'productId'>>, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const validation = validateInput(updateProductUnitSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      if (isElectronPg()) {
        const result = await invokeInventoryRpc('updateProductUnit', { data: { id, ...validation.data } });
        return result.success ? { success: true } : { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      const v = validation.data;
      // Sibling flag clearing + the row update in ONE transaction: as separate
      // statements a failed update left every sibling's flag already cleared.
      const stmts: Array<{ sql: string; params?: unknown[] }> = [];
      if (v.isBase) {
        stmts.push({ sql: 'UPDATE product_units SET is_base = false WHERE product_id = (SELECT product_id FROM product_units WHERE id = $1::uuid AND company_id = $2::uuid) AND company_id = $2::uuid AND id <> $1::uuid', params: [id, companyId] });
      }
      if (v.isDefaultSale) {
        stmts.push({ sql: 'UPDATE product_units SET is_default_sale = false WHERE product_id = (SELECT product_id FROM product_units WHERE id = $1::uuid AND company_id = $2::uuid) AND company_id = $2::uuid AND id <> $1::uuid', params: [id, companyId] });
      }
      if (v.isDefaultPurchase) {
        stmts.push({ sql: 'UPDATE product_units SET is_default_purchase = false WHERE product_id = (SELECT product_id FROM product_units WHERE id = $1::uuid AND company_id = $2::uuid) AND company_id = $2::uuid AND id <> $1::uuid', params: [id, companyId] });
      }
      const fields: string[] = [];
      const params: unknown[] = [];
      let idx = 1;
      if (v.unitId !== undefined) { fields.push(`unit_id = $${idx++}::uuid`); params.push(v.unitId); }
      if (v.factor !== undefined) { fields.push(`factor = $${idx++}::numeric`); params.push(v.factor); }
      if (v.salePrice !== undefined) { fields.push(`sale_price = $${idx++}::numeric`); params.push(v.salePrice); }
      if (v.purchasePrice !== undefined) { fields.push(`purchase_price = $${idx++}::numeric`); params.push(v.purchasePrice); }
      if (v.barcode !== undefined) { fields.push(`barcode = $${idx++}`); params.push(v.barcode); }
      if (v.isBase !== undefined) { fields.push(`is_base = $${idx++}`); params.push(v.isBase); }
      if (v.isDefaultSale !== undefined) { fields.push(`is_default_sale = $${idx++}`); params.push(v.isDefaultSale); }
      if (v.isDefaultPurchase !== undefined) { fields.push(`is_default_purchase = $${idx++}`); params.push(v.isDefaultPurchase); }
      fields.push('updated_at = NOW()');
      if (fields.length === 1) return { success: true };
      params.push(id);
      params.push(companyId);
      stmts.push({
        sql: `UPDATE product_units SET ${fields.join(', ')} WHERE id = $${idx++}::uuid AND company_id = $${idx}::uuid`,
        params,
      });
      const tx = await adapter.transaction(stmts);
      return { success: tx.success, error: tx.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteProductUnit(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokeInventoryRpc('deleteProductUnit', { id });
        if (!result.success) return { success: false, error: result.error };
        const row = result.rows?.[0] as Record<string, unknown> | undefined;
        if (!row || !row.deleted) {
          const remaining = Number(row?.remaining) || 0;
          if (remaining <= 1) return { success: false, error: 'Cannot delete the only unit of a product.' };
          return { success: false, error: 'Unit not found' };
        }
        return { success: true };
      }
      const adapter = await getDbAdapter();
      // Guard: never delete the last remaining unit row of a product.
      const check = await adapter.query(
        'SELECT id, is_base FROM product_units WHERE product_id = (SELECT product_id FROM product_units WHERE id = $1::uuid AND company_id = $2::uuid) AND company_id = $2::uuid',
        [id, companyId]
      );
      if (!check.success) return { success: false, error: check.error };
      const rows = check.rows || [];
      if (rows.length <= 1) {
        return { success: false, error: 'Cannot delete the only unit of a product.' };
      }
      return adapter.query('DELETE FROM product_units WHERE id = $1::uuid AND company_id = $2::uuid', [id, companyId]);
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Warehouses ───────────────────────────────────────────────────────────
  async getWarehouses(companyId: string): Promise<{ success: boolean; data?: Warehouse[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getWarehouses({});
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapRows<Warehouse>(res.rows || []) };
      }

      const adapter = await getDbAdapter();
      const result = await adapter.query(
        'SELECT * FROM warehouses WHERE company_id = $1 AND is_active = true ORDER BY name',
        [companyId]
      );
      if (result.success) {
        return { success: true, data: mapRows<Warehouse>(result.rows) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createWarehouse(data: Omit<Warehouse, 'id'>, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createWarehouseSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      // Phase-80: typed insert on desktop (audit stamps from session).
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.createWarehouse) return { success: false, error: 'RPC unavailable' };
        const res = await surface.createWarehouse({
          name: data.name, code: data.code ?? null, branchId: data.branchId ?? null, isActive: data.isActive ?? true,
        });
        if (!res.success || !res.rows?.[0]) return { success: false, error: res.error };
        return { success: true, id: res.rows[0].id as string };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `INSERT INTO warehouses (company_id, name, code, branch_id, is_active, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [data.companyId, data.name, data.code ?? null, data.branchId ?? null, data.isActive ?? true, safeUserId(_userId), safeUserId(_userId)]
      );
      if (result.success && result.rows?.[0]) {
        return { success: true, id: result.rows[0].id };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateWarehouse(id: string, companyId: string, data: Partial<Warehouse>, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        // Partial update: only the keys the form changed travel. The COLUMN list
        // is decided in the main process, so this payload cannot name one.
        return surface.updateWarehouse({ id, ...data }) as Promise<{ success: boolean; error?: string }>;
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const params: unknown[] = [];
      let idx = 1;
      if (data.name !== undefined) { fields.push(`name = $${idx++}`); params.push(data.name); }
      if (data.code !== undefined) { fields.push(`code = $${idx++}`); params.push(data.code); }
      if (data.branchId !== undefined) { fields.push(`branch_id = $${idx++}`); params.push(data.branchId); }
      if (data.isActive !== undefined) { fields.push(`is_active = $${idx++}`); params.push(data.isActive); }
      fields.push(`updated_by = $${idx++}`);
      params.push(safeUserId(_userId));
      // No `updated_at`: the table has never had one, so stamping it made every
      // warehouse edit fail on both platforms. `updated_by` is the audit trail.
      // NOTE: there is also no "nothing to update" early return here, and there
      // never was one that could fire — `updated_by` is pushed above, so
      // fields.length is never 0. An empty payload therefore rewrites the audit
      // column only. The channel does the same, so the two paths agree.
      params.push(id);
      params.push(companyId);
      return adapter.query(
        `UPDATE warehouses SET ${fields.join(', ')} WHERE id = $${idx++} AND company_id = $${idx}`,
        params
      );
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteWarehouse(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        // The reference check asks four tables whether they still point here,
        // so it is a fact from the database: on this path the main process
        // decides it. The PGlite fallback below keeps an equivalent guard
        // because it has no main process to hold it - one rule per execution
        // path, not one copy in the tree.
        return surface.deleteWarehouse({ id });
      }
      const adapter = await getDbAdapter();
      // Stock rows carry a NOT NULL warehouse_id and the column had no foreign
      // key, so deleting a warehouse holding inventory left stock pointing at a
      // warehouse that no longer resolves from any screen. Migration 0040 makes
      // the database refuse it too; this reports which ledger blocks it.
      const refs = await adapter.query<{ source: string; count: number }>(
        `SELECT source, count(*)::int AS count FROM (
           SELECT 'stock' AS source FROM stock WHERE warehouse_id = $1::uuid AND company_id = $2::uuid
           UNION ALL SELECT 'stock_movements' FROM stock_movements WHERE warehouse_id = $1::uuid AND company_id = $2::uuid
           UNION ALL SELECT 'stock_adjustments' FROM stock_adjustments WHERE warehouse_id = $1::uuid AND company_id = $2::uuid
           UNION ALL SELECT 'warehouse_transfers' FROM warehouse_transfers
             WHERE (from_warehouse_id = $1::uuid OR to_warehouse_id = $1::uuid) AND company_id = $2::uuid
         ) t GROUP BY source HAVING count(*) > 0 ORDER BY source`,
        [id, companyId]
      );
      if (!refs.success) return { success: false, error: refs.error };
      const rows = refs.rows ?? [];
      if (rows.length > 0) {
        return {
          success: false,
          error: `لا يمكن حذف المستودع لوجود حركات أو أرصدة مرتبطة به (${rows.map((r) => `${r.source}: ${r.count}`).join('، ')}). عطّل المستودع بدلاً من حذفه.`,
        };
      }
      return adapter.query('DELETE FROM warehouses WHERE id = $1 AND company_id = $2', [id, companyId]);
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Stock ────────────────────────────────────────────────────────────────
  async getStock(companyId: string): Promise<{ success: boolean; data?: Stock[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getStock({});
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapRows<Stock>(res.rows || []) };
      }

      const adapter = await getDbAdapter();
      const result = await adapter.query(
        'SELECT * FROM stock WHERE company_id = $1',
        [companyId]
      );
      if (result.success) {
        return { success: true, data: mapRows<Stock>(result.rows) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getProductStock(productId: string, companyId: string, warehouseId?: string): Promise<{ success: boolean; data?: Stock[]; error?: string }> {
    try {
      const idValidation = validateInput(z.object({ productId: uuidSchema, companyId: companyIdSchema }), { productId, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Phase-80: typed stock read on desktop.
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.getProductStock) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getProductStock({ productId, warehouseId: warehouseId ?? null });
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapRows<Stock>(res.rows) };
      }
      const adapter = await getDbAdapter();
      let sql = 'SELECT * FROM stock WHERE product_id = $1 AND company_id = $2';
      const params: (string | number)[] = [productId, companyId];
      if (warehouseId) {
        sql += ' AND warehouse_id = $3';
        params.push(warehouseId);
      }
      const result = await adapter.query(sql, params);
      if (result.success) {
        return { success: true, data: mapRows<Stock>(result.rows) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Stock Detailed ───────────────────────────────────────────────────────
  async getStockDetailed(companyId: string): Promise<{ success: boolean; data?: StockItem[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getStockDetailed({});
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapRows<StockItem>(res.rows || []) };
      }

      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT s.*, p.name_ar as product_name, p.code as product_code, p.unit, p.cost_price, w.name as warehouse_name
        FROM stock s
        JOIN products p ON p.id = s.product_id
        JOIN warehouses w ON w.id = s.warehouse_id
        WHERE s.company_id = $1`,
        [companyId]
      );
      if (result.success) {
        return { success: true, data: mapRows<StockItem>(result.rows) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Stock Transfer (warehouse_transfers header + warehouse_transfer_lines) ──
  async createStockTransfer(
    data: Omit<StockTransfer, 'id'> & { lines?: Array<{ productId: string; quantity: number }> },
    _userId?: string
  ): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createStockTransferSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      // Phase-81: typed atomic creation on desktop. Lines are resolved
      // and validated BEFORE the call (the fallback inserts the header
      // first and can orphan it on an empty line list).
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.createStockTransfer) return { success: false, error: 'RPC unavailable' };
        const lines = data.lines && data.lines.length > 0
          ? data.lines
          : (data.productId && data.quantity ? [{ productId: data.productId, quantity: data.quantity }] : []);
        if (lines.length === 0) return { success: false, error: 'يجب إضافة منتج واحد على الأقل' };
        const res = await surface.createStockTransfer({
          header: {
            fromWarehouseId: data.fromWarehouseId, toWarehouseId: data.toWarehouseId, date: data.date,
            transferNumber: data.transferNumber ?? null, reference: data.reference ?? null,
            notes: data.notes ?? null, status: data.status ?? 'draft',
          },
          lines: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
        });
        if (!res.success || !res.rows?.[0]) return { success: false, error: res.error || 'Failed to create transfer header' };
        return { success: true, id: String(res.rows[0].id) };
      }
      const adapter = await getDbAdapter();
      const headerResult = await adapter.query(
        `INSERT INTO warehouse_transfers (company_id, from_warehouse_id, to_warehouse_id, date, transfer_number, reference, notes, status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [data.companyId, data.fromWarehouseId, data.toWarehouseId, data.date, data.transferNumber ?? null, data.reference ?? null, data.notes ?? null, data.status ?? 'draft', safeUserId(_userId), safeUserId(_userId)]
      );
      if (!headerResult.success || !headerResult.rows?.[0]) {
        return { success: false, error: headerResult.error || 'Failed to create transfer header' };
      }
      const transferId = String(headerResult.rows[0].id);
      const lines = data.lines && data.lines.length > 0
        ? data.lines
        : (data.productId && data.quantity ? [{ productId: data.productId, quantity: data.quantity }] : []);
      if (lines.length === 0) {
        return { success: false, error: 'يجب إضافة منتج واحد على الأقل' };
      }
      const placeholders = lines.map((_, i) => `($1, $${i * 2 + 2}, $${i * 2 + 3})`).join(', ');
      const params: unknown[] = [transferId, ...lines.flatMap(l => [l.productId, l.quantity])];
      const lineResult = await adapter.query(
        `INSERT INTO warehouse_transfer_lines (transfer_id, product_id, quantity) VALUES ${placeholders}`,
        params
      );
      if (!lineResult.success) {
        return { success: false, error: lineResult.error };
      }
      return { success: true, id: transferId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getStockTransfers(companyId: string): Promise<{ success: boolean; data?: StockTransfer[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getStockTransfers({});
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapRows<StockTransfer>(res.rows || []) };
      }

      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT wt.id, wt.company_id, wt.from_warehouse_id, wt.to_warehouse_id, wt.date, wt.transfer_number,
                wt.reference, wt.status, wt.notes, wt.created_at,
                fw.name AS from_warehouse_name, tw.name AS to_warehouse_name,
                COUNT(wl.id)::int AS lines_count,
                COALESCE(SUM(wl.quantity), 0) AS total_quantity
         FROM warehouse_transfers wt
         LEFT JOIN warehouses fw ON fw.id = wt.from_warehouse_id
         LEFT JOIN warehouses tw ON tw.id = wt.to_warehouse_id
         LEFT JOIN warehouse_transfer_lines wl ON wl.transfer_id = wt.id
         WHERE wt.company_id = $1
         GROUP BY wt.id, fw.name, tw.name
         ORDER BY wt.created_at DESC`,
        [companyId]
      );
      if (result.success) {
        return { success: true, data: mapRows<StockTransfer>(result.rows) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // Phase-48: paginated transfers (window + server search) — the AI
  // search tool no longer pulls the whole warehouse_transfers table.
  async getStockTransfersPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    filters?: { status?: string; search?: string }
  ): Promise<PaginatedQueryResult<StockTransfer>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getStockTransfersPaginated({
          page: p, pageSize: ps,
          status: filters?.status || null,
          search: filters?.search || null,
        });
        if (!res.success) return { success: false, error: res.error };
        const { rows, total } = splitPagedRpcRows(res.rows);
        return { success: true, data: paginatedResult(mapRows<StockTransfer>(rows), total, p, ps) };
      }

      const adapter = await getDbAdapter();
      const conditions: string[] = ['wt.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`wt.status = $${params.length}`);
      }
      if (filters?.search) {
        params.push(`%${filters.search}%`);
        conditions.push(`(fw.name ILIKE $${params.length} OR tw.name ILIKE $${params.length} OR wt.status ILIKE $${params.length} OR wt.transfer_number ILIKE $${params.length} OR wt.reference ILIKE $${params.length})`);
      }
      const where = conditions.join(' AND ');

      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM warehouse_transfers wt LEFT JOIN warehouses fw ON fw.id = wt.from_warehouse_id LEFT JOIN warehouses tw ON tw.id = wt.to_warehouse_id WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps);
      params.push(offset);
      const dataResult = await adapter.query(
        `SELECT wt.id, wt.company_id, wt.from_warehouse_id, wt.to_warehouse_id, wt.date, wt.transfer_number,
                wt.reference, wt.status, wt.notes, wt.created_at,
                fw.name AS from_warehouse_name, tw.name AS to_warehouse_name,
                COUNT(wl.id)::int AS lines_count,
                COALESCE(SUM(wl.quantity), 0) AS total_quantity
         FROM warehouse_transfers wt
         LEFT JOIN warehouses fw ON fw.id = wt.from_warehouse_id
         LEFT JOIN warehouses tw ON tw.id = wt.to_warehouse_id
         LEFT JOIN warehouse_transfer_lines wl ON wl.transfer_id = wt.id
         WHERE ${where}
         GROUP BY wt.id, fw.name, tw.name
         ORDER BY wt.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };
      return { success: true, data: paginatedResult(mapRows<StockTransfer>(dataResult.rows || []), total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getStockTransferLines(transferId: string, companyId: string): Promise<{ success: boolean; data?: Array<{ id: string; productId: string; productName?: string; quantity: number }>; error?: string }> {
    try {
      const idValidation = validateInput(z.object({ id: uuidSchema, companyId: companyIdSchema }), { id: transferId, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Phase-81: typed lines read on desktop.
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.getStockTransferLines) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getStockTransferLines({ transferId });
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapRows<{ id: string; productId: string; productName?: string; quantity: number }>(res.rows) };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT wl.id, wl.product_id, wl.quantity, p.name_ar AS product_name, p.code AS product_code
           FROM warehouse_transfer_lines wl
           LEFT JOIN products p ON p.id = wl.product_id
          WHERE wl.transfer_id = $1
            AND EXISTS (SELECT 1 FROM warehouse_transfers wt WHERE wt.id = wl.transfer_id AND wt.company_id = $2)
          ORDER BY p.name_ar`,
        [transferId, companyId]
      );
      if (result.success) {
        return { success: true, data: mapRows<{ id: string; productId: string; productName?: string; quantity: number }>(result.rows) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteStockTransfer(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        return surface.deleteStockTransfer({ id });
      }

      const adapter = await getDbAdapter();
      const del = await adapter.query(
        `DELETE FROM warehouse_transfer_lines WHERE transfer_id IN (SELECT id FROM warehouse_transfers WHERE id = $1 AND company_id = $2)`,
        [id, companyId]
      );
      if (!del.success) return { success: false, error: del.error };
      return adapter.query(
        `DELETE FROM warehouse_transfers WHERE id = $1 AND company_id = $2`,
        [id, companyId]
      );
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async completeStockTransfer(id: string, companyId: string, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      // Phase 4: transfers respect the negative-issue policy — when allowed,
      // the atomic floor below is skipped (documented override, audited).
      const { getStockPolicies: getTransferPolicies } = await import('@/core/utils/stockPolicy');
      const transferPolicies = await getTransferPolicies(companyId, adapter);
      const enforceFloor = !transferPolicies.allowNegativeIssue;
      // Phase-81: typed atomic completion on desktop (handler re-reads
      // the draft header under its transaction lock).
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.completeStockTransfer) return { success: false, error: 'RPC unavailable' };
        const res = await surface.completeStockTransfer({ id, enforceFloor, userId: _userId ?? null });
        return res.success ? { success: true } : { success: false, error: res.error };
      }
      const hdr = await adapter.query(
        `SELECT from_warehouse_id, to_warehouse_id FROM warehouse_transfers WHERE id = $1 AND company_id = $2 AND status = 'draft'`,
        [id, companyId]
      );
      if (!hdr.success || !hdr.rows?.[0]) return { success: false, error: 'Transfer not found or not in draft status' };
      const fromId = String((hdr.rows[0] as Record<string, unknown>).from_warehouse_id);
      const toId = String((hdr.rows[0] as Record<string, unknown>).to_warehouse_id);
      const tx: Array<{ sql: string; params?: unknown[] }> = [];
      // Atomic floor FIRST: abort the whole transaction when any line
      // exceeds source stock. A JS pre-check alone races (concurrent
      // transfers / manufacturing issues between check and commit) and could
      // drive stock negative. The CASE raises division_by_zero on shortfall
      // → the adapter rolls the transaction back; NOTHING is half-moved
      // (no movements, no stock change, status stays draft). Callers map
      // the cryptic PG error to a friendly shortage message.
      // NOTE: the denominator MUST be a runtime aggregate, never the
      // constant 1/0 — PostgreSQL constant-folds 1/0 at PLAN time and would
      // abort EVERY transfer (proven live: sufficient case threw too).
      if (enforceFloor) {
        tx.push({
          sql: `SELECT CASE WHEN EXISTS (
                  SELECT 1 FROM warehouse_transfer_lines wtl
                  LEFT JOIN stock s ON s.company_id = $2::uuid AND s.product_id = wtl.product_id AND s.warehouse_id = $3::uuid
                 WHERE wtl.transfer_id = $1::uuid AND COALESCE(s.quantity, 0) < wtl.quantity
                ) THEN 1 / (SELECT COUNT(*) FROM warehouse_transfer_lines WHERE transfer_id = $1::uuid AND 1 = 0) ELSE 1 END AS stock_floor_ok`,
          params: [id, companyId, fromId],
        });
      }
      // Ensure destination stock rows exist
      tx.push({
        sql: `INSERT INTO stock (company_id, product_id, warehouse_id, quantity)
              SELECT $2::uuid, wtl.product_id, $3::uuid, 0
                FROM warehouse_transfer_lines wtl
                LEFT JOIN stock s ON s.company_id = $2::uuid AND s.product_id = wtl.product_id AND s.warehouse_id = $3::uuid
               WHERE wtl.transfer_id = $1::uuid AND s.id IS NULL
               GROUP BY wtl.product_id`,
        params: [id, companyId, toId],
      });
      // Movements: out from source, in to destination
      tx.push({
        sql: `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_at)
              SELECT $2::uuid, wtl.product_id, $3::uuid, 'transfer', wtl.quantity, $1, 'تحويل صادر', NOW()
                FROM warehouse_transfer_lines wtl WHERE wtl.transfer_id = $1::uuid`,
        params: [id, companyId, fromId],
      });
      tx.push({
        sql: `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_at)
              SELECT $2::uuid, wtl.product_id, $4::uuid, 'transfer', wtl.quantity, $1, 'تحويل وارد', NOW()
                FROM warehouse_transfer_lines wtl WHERE wtl.transfer_id = $1::uuid`,
        params: [id, companyId, fromId, toId],
      });
      // Stock updates
      tx.push({
        sql: `UPDATE stock s SET quantity = s.quantity - sub.qty, updated_at = NOW()
                FROM (SELECT product_id, SUM(quantity) AS qty FROM warehouse_transfer_lines WHERE transfer_id = $1::uuid GROUP BY product_id) sub
               WHERE s.company_id = $2::uuid AND s.warehouse_id = $3::uuid AND s.product_id = sub.product_id`,
        params: [id, companyId, fromId],
      });
      tx.push({
        sql: `UPDATE stock s SET quantity = s.quantity + sub.qty, updated_at = NOW()
                FROM (SELECT product_id, SUM(quantity) AS qty FROM warehouse_transfer_lines WHERE transfer_id = $1::uuid GROUP BY product_id) sub
               WHERE s.company_id = $2::uuid AND s.warehouse_id = $3::uuid AND s.product_id = sub.product_id`,
        params: [id, companyId, toId],
      });
      // Flip status
      tx.push({
        sql: `UPDATE warehouse_transfers SET status = 'completed', updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid`,
        params: [id, companyId, safeUserId(_userId)],
      });
      const result = await adapter.transaction(tx);
      return result.success ? { success: true } : { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Inventory Transactions (backed by stock_movements) ────────────────────
  async getInventoryTransactions(companyId: string): Promise<{ success: boolean; data?: InventoryTransaction[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getInventoryTransactions({});
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapRows<InventoryTransaction>(res.rows || []) };
      }

      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT sm.id, sm.company_id, sm.product_id, sm.warehouse_id, sm.type, sm.quantity,
                sm.reference, sm.notes, sm.created_at, sm.created_at AS date,
                p.name_ar AS product_name, p.code AS product_code,
                w.name AS warehouse_name
           FROM stock_movements sm
           LEFT JOIN products p ON p.id = sm.product_id
           LEFT JOIN warehouses w ON w.id = sm.warehouse_id
          WHERE sm.company_id = $1
          ORDER BY sm.created_at DESC`,
        [companyId]
      );
      if (result.success) {
        return { success: true, data: mapRows<InventoryTransaction>(result.rows) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getInventoryTransactionsPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    // Phase-47: search = ILIKE over product name / movement type.
    filters?: { type?: string; productId?: string; search?: string }
  ): Promise<PaginatedQueryResult<InventoryTransaction>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getInventoryTransactionsPaginated({ page: p, pageSize: ps, ...{ type: filters?.type, productId: filters?.productId, search: filters?.search } });
        if (!res.success) return { success: false, error: res.error };
        const { rows, total } = splitPagedRpcRows(res.rows);
        const paged = mapRows<InventoryTransaction>(rows);
        return { success: true, data: paginatedResult(paged, total, p, ps) };
      }

      const adapter = await getDbAdapter();

      const conditions: string[] = ['sm.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.type) {
        params.push(filters.type);
        conditions.push(`sm.type = $${params.length}`);
      }
      if (filters?.productId) {
        params.push(filters.productId);
        conditions.push(`sm.product_id = $${params.length}`);
      }
      if (filters?.search) {
        params.push(`%${filters.search}%`);
        conditions.push(`(p.name_ar ILIKE $${params.length} OR sm.type ILIKE $${params.length})`);
      }
      const where = conditions.join(' AND ');

      // Phase-48 fix: the count query needs the same joins the search
      // condition references (p.name_ar) — without them the fallback
      // count errors whenever a search filter is present.
      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM stock_movements sm LEFT JOIN products p ON p.id = sm.product_id LEFT JOIN warehouses w ON w.id = sm.warehouse_id WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps);
      params.push(offset);
      const limitIdx = params.length - 1;
      const offsetIdx = params.length;

      const dataResult = await adapter.query(
        `SELECT sm.*, sm.created_at AS date, p.name_ar as product_name, w.name as warehouse_name
         FROM stock_movements sm
         LEFT JOIN products p ON sm.product_id = p.id
         LEFT JOIN warehouses w ON sm.warehouse_id = w.id
         WHERE ${where}
         ORDER BY sm.created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };

      const items = mapRows<InventoryTransaction>(dataResult.rows || []);
      return { success: true, data: paginatedResult(items, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createInventoryTransaction(data: Omit<InventoryTransaction, 'id'>, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createInventoryTransactionSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      const adapter = await getDbAdapter();
      const qty = Number(data.quantity) || 0;
      // P1 fix: signed adjustment directions (adjustment_in/out) settle the
      // stock delta by SIGN — the old `data.type === 'out' ? -qty : qty` added
      // shortage adjustments instead of subtracting them.
      // Phase 4: manual outflows (out + adjustment_out) respect the
      // negative-issue policy.
      if ((data.type === 'out' || data.type === 'adjustment_out') && qty > 0) {
        const { getStockPolicies, checkStockSufficiency, formatShortages } =
          await import('@/core/utils/stockPolicy');
        const policies = await getStockPolicies(data.companyId, adapter);
        const gate = await checkStockSufficiency(
          data.companyId,
          [{ productId: data.productId, baseQty: qty }],
          adapter,
          data.warehouseId
        );
        if (!gate.ok && !policies.allowNegativeIssue) {
          return { success: false, error: `المخزون لا يكفي للصرف (${formatShortages(gate.shortages)})` };
        }
      }
      const delta = data.type === 'out' || data.type === 'adjustment_out' ? -qty : qty;
      // Phase-82: typed single-transaction write on desktop.
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.createInventoryTransaction) return { success: false, error: 'RPC unavailable' };
        const res = await surface.createInventoryTransaction({
          type: data.type, productId: data.productId, warehouseId: data.warehouseId,
          quantity: qty, delta, reference: data.reference ?? null, notes: data.notes ?? null,
          userId: safeUserId(_userId),
        });
        if (!res.success) return { success: false, error: res.error };
        return { success: true, id: res.rows?.[0]?.id as string | undefined };
      }
      // Skip stock update for transfers (handled by dedicated transfer flow)
      if (data.type === 'transfer') {
        const result = await adapter.query(
          `INSERT INTO stock_movements (company_id, type, product_id, warehouse_id, quantity, reference, notes, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [data.companyId, data.type, data.productId, data.warehouseId, qty, data.reference ?? null, data.notes ?? null, safeUserId(_userId), safeUserId(_userId)]
        );
        if (result.success && result.rows?.[0]) return { success: true, id: result.rows[0].id };
        return { success: false, error: result.error };
      }
      const tx = await adapter.transaction([
        {
          sql: `INSERT INTO stock_movements (company_id, type, product_id, warehouse_id, quantity, reference, notes, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          params: [data.companyId, data.type, data.productId, data.warehouseId, qty, data.reference ?? null, data.notes ?? null, safeUserId(_userId), safeUserId(_userId)],
        },
        {
          sql: `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
          params: [data.companyId, data.productId, data.warehouseId],
        },
        {
          sql: `UPDATE stock SET quantity = quantity + $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
          params: [delta, data.companyId, data.productId, data.warehouseId],
        },
      ]);
      if (!tx.success) return { success: false, error: tx.error };
      const first = (tx.results?.[0] as { rows?: Array<{ id: string }> } | undefined)?.rows?.[0];
      return { success: true, id: first?.id };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Multi-line inventory document (صرف/توريد بأكثر من صنف) ──────────────────
  // Header + lines, ONE atomic transaction (no partial). Stock movements per
  // line; stock updated grouped per (product, warehouse); shared `reference`.
  // Per-line `quantity` is base units. `warehouseId` per line falls back to
  // document `warehouseId`. `type` shared. Outflows respect negative-issue policy.
  async createInventoryTransactions(
    data: {
      companyId: string;
      date: string;
      type: InventoryTransaction['type'];
      warehouseId?: string;
      reference?: string;
      notes?: string;
      lines: Array<{ productId: string; warehouseId?: string; quantity: number; notes?: string }>;
    },
    _userId?: string
  ): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createInventoryTransactionsSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      const adapter = await getDbAdapter();
      const { getStockPolicies, checkStockSufficiency, formatShortages } = await import('@/core/utils/stockPolicy');
      const type = data.type;
      const isOut = type === 'out' || type === 'adjustment_out';
      const isTransfer = type === 'transfer';
      const userId = safeUserId(_userId);
      // Resolve per-line warehouse (doc fallback) + require one.
      const lines = data.lines.map((l) => ({
        productId: l.productId,
        warehouseId: l.warehouseId || data.warehouseId || '',
        quantity: Number(l.quantity) || 0,
        notes: l.notes ?? null,
      })).filter((l) => l.quantity > 0);
      if (lines.length === 0) return { success: false, error: 'يجب إضافة صنف واحد على الأقل بكمية موجبة' };
      if (lines.some((l) => !l.warehouseId)) return { success: false, error: 'المستودع مطلوب لكل صنف' };

      // Atomic stock sufficiency for outflows (grouped per product+warehouse), no race.
      if (isOut && lines.length > 0) {
        const policies = await getStockPolicies(data.companyId, adapter);
        // group per product+warehouse
        const grouped = new Map<string, { productId: string; baseQty: number; warehouseId: string }>();
        for (const l of lines) {
          const key = `${l.productId}|${l.warehouseId}`;
          const g = grouped.get(key);
          if (g) g.baseQty += l.quantity; else grouped.set(key, { productId: l.productId, baseQty: l.quantity, warehouseId: l.warehouseId });
        }
        for (const g of grouped.values()) {
          const gate = await checkStockSufficiency(data.companyId, [{ productId: g.productId, baseQty: g.baseQty }], adapter, g.warehouseId);
          if (!gate.ok && !policies.allowNegativeIssue) {
            return { success: false, error: `المخزون لا يكفي للصرف (${formatShortages(gate.shortages)})` };
          }
        }
      }

      // signed delta per line (matches createInventoryTransaction)
      const deltaFor = (qty: number): number => {
        if (type === 'out' || type === 'adjustment_out') return -qty;
        return qty; // in, adjustment, adjustment_in, transfer (transfer stock not moved here)
      };

      const tx: Array<{ sql: string; params?: unknown[] }> = [];
      for (const l of lines) {
        tx.push({
          sql: `INSERT INTO stock_movements (company_id, type, product_id, warehouse_id, quantity, reference, notes, created_by, updated_by) VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::numeric, $6, $7, $8::uuid, $9::uuid)`,
          params: [data.companyId, type, l.productId, l.warehouseId, l.quantity, data.reference ?? null, l.notes ?? data.notes ?? null, userId, userId],
        });
      }
      if (!isTransfer) {
        // Ensure stock rows exist for every (product, warehouse) in the doc.
        const seen = new Set<string>();
        for (const l of lines) {
          const key = `${l.productId}|${l.warehouseId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          tx.push({
            sql: `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
            params: [data.companyId, l.productId, l.warehouseId],
          });
        }
        // Grouped stock update per (product, warehouse).
        const grouped = new Map<string, { productId: string; warehouseId: string; qty: number }>();
        for (const l of lines) {
          const key = `${l.productId}|${l.warehouseId}`;
          const g = grouped.get(key);
          if (g) g.qty += l.quantity; else grouped.set(key, { productId: l.productId, warehouseId: l.warehouseId, qty: l.quantity });
        }
        for (const g of grouped.values()) {
          const delta = deltaFor(g.qty);
          tx.push({
            sql: `UPDATE stock SET quantity = quantity + $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
            params: [delta, data.companyId, g.productId, g.warehouseId],
          });
        }
      }
      // Phase-82: structured multi-line write on desktop.
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.createInventoryTransactions) return { success: false, error: 'RPC unavailable' };
        const groupedMap = new Map<string, { productId: string; warehouseId: string; delta: number }>();
        for (const l of lines) {
          const key = `${l.productId}|${l.warehouseId}`;
          const g = groupedMap.get(key);
          if (g) g.delta += deltaFor(l.quantity);
          else groupedMap.set(key, { productId: l.productId, warehouseId: l.warehouseId, delta: deltaFor(l.quantity) });
        }
        const res = await surface.createInventoryTransactions({
          type, reference: data.reference ?? null, docNotes: data.notes ?? null,
          userId: safeUserId(_userId),
          lines: lines.map((l) => ({ productId: l.productId, warehouseId: l.warehouseId, quantity: l.quantity, notes: l.notes })),
          grouped: [...groupedMap.values()],
        });
        return res.success ? { success: true } : { success: false, error: res.error };
      }
      const txRes = await adapter.transaction(tx);
      if (!txRes.success) return { success: false, error: txRes.error };
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteInventoryTransaction(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        return surface.deleteInventoryTransaction({ id });
      }

      const adapter = await getDbAdapter();
      return adapter.query('DELETE FROM stock_movements WHERE id = $1 AND company_id = $2', [id, companyId]);
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Stock Adjustments ──────────────────────────────────────────────────────
  async getStockAdjustments(companyId: string): Promise<{ success: boolean; data?: StockAdjustment[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getStockAdjustments({});
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapRows<StockAdjustment>(res.rows || []) };
      }

      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT sa.*, p.name_ar AS product_name, p.code AS product_code,
                w.name AS warehouse_name, u.username AS approved_by_name,
                COALESCE((
                  SELECT json_agg(json_build_object(
                    'id', sal.id, 'productId', sal.product_id, 'warehouseId', sal.warehouse_id,
                    'systemQty', sal.system_qty, 'actualQty', sal.actual_qty, 'difference', sal.difference,
                    'unitCost', sal.unit_cost, 'reason', sal.reason
                  ) ORDER BY sal.created_at)
                  FROM stock_adjustment_lines sal WHERE sal.adjustment_id = sa.id
                ), '[]'::json) AS lines
           FROM stock_adjustments sa
           LEFT JOIN products p ON p.id = sa.product_id
           LEFT JOIN warehouses w ON w.id = sa.warehouse_id
           LEFT JOIN users u ON u.id = sa.approved_by
          WHERE sa.company_id = $1
          ORDER BY sa.date DESC, sa.created_at DESC`,
        [companyId]
      );
      if (result.success) {
        return { success: true, data: mapRows<StockAdjustment>(result.rows) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // Phase-48: paginated adjustments (window + server search).
  async getStockAdjustmentsPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    filters?: { status?: string; search?: string }
  ): Promise<PaginatedQueryResult<StockAdjustment>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getStockAdjustmentsPaginated({
          page: p, pageSize: ps,
          status: filters?.status || null,
          search: filters?.search || null,
        });
        if (!res.success) return { success: false, error: res.error };
        const { rows, total } = splitPagedRpcRows(res.rows);
        return { success: true, data: paginatedResult(mapRows<StockAdjustment>(rows), total, p, ps) };
      }

      const adapter = await getDbAdapter();
      const conditions: string[] = ['sa.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`sa.status = $${params.length}`);
      }
      if (filters?.search) {
        params.push(`%${filters.search}%`);
        conditions.push(`(p.name_ar ILIKE $${params.length} OR w.name ILIKE $${params.length} OR sa.status ILIKE $${params.length})`);
      }
      const where = conditions.join(' AND ');

      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM stock_adjustments sa LEFT JOIN products p ON p.id = sa.product_id LEFT JOIN warehouses w ON w.id = sa.warehouse_id WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps);
      params.push(offset);
      const dataResult = await adapter.query(
        `SELECT sa.*, p.name_ar AS product_name, p.code AS product_code,
                w.name AS warehouse_name, u.username AS approved_by_name,
                COALESCE((
                  SELECT json_agg(json_build_object(
                    'id', sal.id, 'productId', sal.product_id, 'warehouseId', sal.warehouse_id,
                    'systemQty', sal.system_qty, 'actualQty', sal.actual_qty, 'difference', sal.difference,
                    'unitCost', sal.unit_cost, 'reason', sal.reason
                  ) ORDER BY sal.created_at)
                  FROM stock_adjustment_lines sal WHERE sal.adjustment_id = sa.id
                ), '[]'::json) AS lines
           FROM stock_adjustments sa
           LEFT JOIN products p ON p.id = sa.product_id
           LEFT JOIN warehouses w ON w.id = sa.warehouse_id
           LEFT JOIN users u ON u.id = sa.approved_by
          WHERE ${where}
          ORDER BY sa.date DESC, sa.created_at DESC
          LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };
      return { success: true, data: paginatedResult(mapRows<StockAdjustment>(dataResult.rows || []), total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createStockAdjustment(data: Omit<StockAdjustment, 'id'>, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createStockAdjustmentSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      const adapter = await getDbAdapter();
      const userId = safeUserId(_userId);
      // Multi-line: `lines[]` (optional). Header `stock_adjustments` + child
      // `stock_adjustment_lines`, one atomic transaction. Header totals = Σ lines.
      const linesIn = Array.isArray((data as { lines?: Array<Record<string, unknown>> }).lines)
        ? (data as { lines: Array<{ productId: string; warehouseId?: string; systemQty?: number; actualQty?: number; difference?: number; unitCost?: number; reason?: string }> }).lines
        : [];
      const computedLine = (l: { productId: string; warehouseId?: string; systemQty?: number; actualQty?: number; difference?: number; unitCost?: number; reason?: string }) => {
        const systemQty = Number(l.systemQty) || 0;
        const actualQty = Number(l.actualQty) || 0;
        const difference = l.difference !== undefined ? Number(l.difference) || 0 : actualQty - systemQty;
        return { productId: l.productId, warehouseId: l.warehouseId || data.warehouseId || null, systemQty, actualQty, difference, unitCost: l.unitCost !== undefined ? Number(l.unitCost) || 0 : null, reason: l.reason ?? null };
      };
      const lines = linesIn.map(computedLine).filter((l) => l.productId);
      const headerProductId = lines.length > 0 ? (lines[0].productId) : (data.productId ?? null);
      const headerWarehouseId = lines.length > 0 ? (lines[0].warehouseId ?? data.warehouseId ?? null) : (data.warehouseId ?? null);
      const sumSystem = lines.reduce((s, l) => s + l.systemQty, 0);
      const sumActual = lines.reduce((s, l) => s + l.actualQty, 0);
      const sumDiff = lines.reduce((s, l) => s + l.difference, 0);
      const headerSystemQty = lines.length > 0 ? sumSystem : (Number(data.systemQty) || 0);
      const headerActualQty = lines.length > 0 ? sumActual : (Number(data.actualQty) || 0);
      const headerDifference = lines.length > 0 ? sumDiff : (Number(data.difference) || 0);

      // Phase-82: typed atomic creation on desktop (header + lines in
      // one main-process transaction; same computed header/lines).
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.createStockAdjustment) return { success: false, error: 'RPC unavailable' };
        const res = await surface.createStockAdjustment({
          header: {
            date: data.date, adjustmentNumber: data.adjustmentNumber ?? null,
            productId: headerProductId, warehouseId: headerWarehouseId,
            systemQty: headerSystemQty, actualQty: headerActualQty, difference: headerDifference,
            reason: data.reason ?? null, status: data.status ?? 'draft', unitCost: data.unitCost ?? null,
          },
          lines: lines.length > 0 ? lines : null,
          userId,
        });
        if (!res.success || !res.rows?.[0]) return { success: false, error: res.error };
        return { success: true, id: String(res.rows[0].id) };
      }

      // Single atomic statement: WITH ins AS (INSERT header RETURNING id),
      // lines_ins AS (INSERT child lines SELECT ins.id, ... CROSS JOIN VALUES)
      const headerParams: unknown[] = [data.companyId, data.date, data.adjustmentNumber ?? null, headerProductId, headerWarehouseId, headerSystemQty, headerActualQty, headerDifference, data.reason ?? null, data.status ?? 'draft', data.unitCost ?? null, userId, userId];
      let sql: string;
      const params: unknown[] = [...headerParams];
      if (lines.length > 0) {
        const off = headerParams.length;
        const valueRows = lines.map((_l, i) => {
          const b = off + i * 7;
          return `($${b + 1}::uuid, $${b + 2}::uuid, $${b + 3}::numeric, $${b + 4}::numeric, $${b + 5}::numeric, $${b + 6}::numeric, $${b + 7})`;
        }).join(', ');
        for (const l of lines) params.push(l.productId, l.warehouseId, l.systemQty, l.actualQty, l.difference, l.unitCost, l.reason);
        sql = `WITH ins AS (
                 INSERT INTO stock_adjustments (company_id, date, adjustment_number, product_id, warehouse_id, system_qty, actual_qty, difference, reason, status, unit_cost, created_by, updated_by)
                 VALUES ($1::uuid, $2::date, $3, $4::uuid, $5::uuid, $6::numeric, $7::numeric, $8::numeric, $9, $10, $11::numeric, $12::uuid, $13::uuid) RETURNING id
               ), lines_ins AS (
                 INSERT INTO stock_adjustment_lines (adjustment_id, company_id, product_id, warehouse_id, system_qty, actual_qty, difference, unit_cost, reason)
                 SELECT ins.id, $1::uuid, v.product_id, v.warehouse_id, v.system_qty, v.actual_qty, v.difference, v.unit_cost, v.reason
                 FROM ins CROSS JOIN (VALUES ${valueRows}) v(product_id, warehouse_id, system_qty, actual_qty, difference, unit_cost, reason)
                 RETURNING 1
               ) SELECT id FROM ins`;
      } else {
        sql = `INSERT INTO stock_adjustments (company_id, date, adjustment_number, product_id, warehouse_id, system_qty, actual_qty, difference, reason, status, unit_cost, created_by, updated_by) VALUES ($1::uuid, $2::date, $3, $4::uuid, $5::uuid, $6::numeric, $7::numeric, $8::numeric, $9, $10, $11::numeric, $12::uuid, $13::uuid) RETURNING id`;
      }
      const result = await adapter.query(sql, params);
      if (result.success && result.rows?.[0]) {
        return { success: true, id: String((result.rows[0] as { id: string }).id) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateStockAdjustment(id: string, companyId: string, data: Partial<StockAdjustment>, _updatedBy?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        return surface.updateStockAdjustment({ id, ...data }) as Promise<{ success: boolean; error?: string }>;
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const params: unknown[] = [];
      let idx = 1;
      if (data.systemQty !== undefined) { fields.push(`system_qty = $${idx++}`); params.push(data.systemQty); }
      if (data.actualQty !== undefined) { fields.push(`actual_qty = $${idx++}`); params.push(data.actualQty); }
      if (data.difference !== undefined) { fields.push(`difference = $${idx++}`); params.push(data.difference); }
      if (data.reason !== undefined) { fields.push(`reason = $${idx++}`); params.push(data.reason); }
      if (data.unitCost !== undefined) { fields.push(`unit_cost = $${idx++}`); params.push(data.unitCost); }
      if (data.warehouseId !== undefined) { fields.push(`warehouse_id = $${idx++}`); params.push(data.warehouseId); }
      // `status` is deliberately absent, on this path and on the channel's. It
      // used to be settable here, which is the P0-4 shape: a status flip with no
      // journal entry and no stock movement, since both live in
      // postStockAdjustment. No caller sent it (the page and the AI tool send
      // quantities, reason and cost), so removing it costs nothing and closes a
      // way to bypass the posting path.
      fields.push(`updated_by = $${idx++}`);
      params.push(_updatedBy || null);
      fields.push('updated_at = NOW()');
      // Multi-line `stock_adjustment_lines`: when `lines` provided, replace
      // child rows atomically with the header update (one transaction).
      const newLines = Array.isArray(data.lines) ? data.lines : null;
      if (newLines) {
        const headerSql = `UPDATE stock_adjustments SET ${fields.join(', ')} WHERE id = $${idx++} AND company_id = $${idx}`;
        const headerParams = [...params, id, companyId];
        const tx: Array<{ sql: string; params?: unknown[] }> = [
          { sql: headerSql, params: headerParams },
          { sql: `DELETE FROM stock_adjustment_lines WHERE adjustment_id = $1::uuid AND company_id = $2::uuid`, params: [id, companyId] },
        ];
        const clean = newLines.filter((l) => l.productId);
        for (const l of clean) {
          const systemQty = Number(l.systemQty) || 0;
          const actualQty = Number(l.actualQty) || 0;
          const difference = l.difference !== undefined ? (Number(l.difference) || 0) : actualQty - systemQty;
          tx.push({
            sql: `INSERT INTO stock_adjustment_lines (adjustment_id, company_id, product_id, warehouse_id, system_qty, actual_qty, difference, unit_cost, reason) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::numeric, $6::numeric, $7::numeric, $8::numeric, $9)`,
            params: [id, companyId, l.productId, l.warehouseId || null, systemQty, actualQty, difference, l.unitCost !== undefined ? (Number(l.unitCost) || 0) : null, l.reason ?? null],
          });
        }
        const txRes = await adapter.transaction(tx);
        return txRes.success ? { success: true } : { success: false, error: txRes.error };
      }
      params.push(id);
      params.push(companyId);
      return adapter.query(
        `UPDATE stock_adjustments SET ${fields.join(', ')} WHERE id = $${idx++} AND company_id = $${idx}`,
        params
      );
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async approveStockAdjustment(id: string, companyId: string, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      if (isElectronPg()) {
        // The approver is the session user — the channel takes no approver
        // argument, so "approved by" can only ever be whoever pressed the
        // button. Moving inventory and posting the variance entry is a
        // certification, not a description.
        const result = await window.electronDB!.inventory!.approveStockAdjustment({ id });
        return { success: result.success, error: result.error };
      }
      const actor = safeUserId(_userId);
      return adapter.query(
        `UPDATE stock_adjustments SET status = 'approved', approved_by = $1, approved_at = NOW(), updated_by = $2, updated_at = NOW() WHERE id = $3 AND company_id = $4`,
        [actor, actor, id, companyId]
      );
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async postStockAdjustment(id: string, companyId: string, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      // Phase-82: posting snapshot + lines via typed RPCs on desktop.
      let adj: Record<string, unknown>;
      let lineRows: Array<Record<string, unknown>>;
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.getStockAdjustmentForPosting || !surface?.getStockAdjustmentLinesForPosting) {
          return { success: false, error: 'RPC unavailable' };
        }
        const chkRes = await surface.getStockAdjustmentForPosting({ id });
        if (!chkRes.success || !chkRes.rows?.[0]) return { success: false, error: 'Adjustment not found or not in draft/approved status' };
        adj = chkRes.rows[0] as Record<string, unknown>;
        const linesRes = await surface.getStockAdjustmentLinesForPosting({ id });
        lineRows = linesRes.success ? ((linesRes.rows || []) as Array<Record<string, unknown>>) : [];
      } else {
        const chk = await adapter.query(
          `SELECT sa.product_id, sa.warehouse_id, sa.system_qty, sa.actual_qty, sa.difference, sa.reason, sa.date, sa.unit_cost, p.name_ar AS product_name, p.cost_price
             FROM stock_adjustments sa LEFT JOIN products p ON p.id = sa.product_id
            WHERE sa.id = $1 AND sa.company_id = $2 AND sa.status IN ('draft','approved')`,
          [id, companyId]
        );
        if (!chk.success || !chk.rows?.[0]) return { success: false, error: 'Adjustment not found or not in draft/approved status' };
        adj = chk.rows[0] as Record<string, unknown>;
        // Multi-line `stock_adjustment_lines` (fall back to header single line).
        const linesRes = await adapter.query(
          `SELECT sal.product_id, sal.warehouse_id, sal.system_qty, sal.actual_qty, sal.difference, sal.unit_cost, sal.reason, p.name_ar AS product_name, p.cost_price
             FROM stock_adjustment_lines sal LEFT JOIN products p ON p.id = sal.product_id
            WHERE sal.adjustment_id = $1::uuid AND sal.company_id = $2::uuid
            ORDER BY sal.created_at`,
          [id, companyId]
        );
        lineRows = linesRes.success ? (linesRes.rows as Record<string, unknown>[]) : [];
      }
      const headerWarehouseId = adj.warehouse_id ? String(adj.warehouse_id) : '';
      const reason = String(adj.reason || '');
      const unitCostOf = (stored: unknown, costPrice: unknown): number => {
        const s = stored !== null && stored !== undefined && stored !== '' ? Number(stored) : NaN;
        return !isNaN(s) && s > 0 ? s : (Number(costPrice) || 0);
      };
      const lines: Array<{ productId: string; warehouseId: string; actualQty: number; difference: number; unitCost: number; productName: string; reason: string }> =
        lineRows.length > 0
          ? lineRows.map((l) => {
              const productId = String(l.product_id);
              const systemQty = Number(l.system_qty) || 0;
              const actualQty = Number(l.actual_qty) || 0;
              const difference = l.difference !== null && l.difference !== undefined ? (Number(l.difference) || 0) : actualQty - systemQty;
              return {
                productId,
                warehouseId: l.warehouse_id ? String(l.warehouse_id) : headerWarehouseId,
                actualQty,
                difference,
                unitCost: unitCostOf(l.unit_cost, l.cost_price),
                productName: String(l.product_name || productId),
                reason: String(l.reason || reason || ''),
              };
            })
          : [(() => {
              const productId = String(adj.product_id);
              const actualQty = Number(adj.actual_qty) || 0;
              return {
                productId,
                warehouseId: headerWarehouseId,
                actualQty,
                difference: Number(adj.difference) || 0,
                unitCost: unitCostOf(adj.unit_cost, adj.cost_price),
                productName: String(adj.product_name || productId),
                reason,
              };
            })()];
      // `lines` is non-empty (header fallback always produces one line).
      // toDateString (never String()): raw pg DATE values are Date objects
      // whose locale format PG rejects as ::date (Phase 45 trap).
      const adjDate = toDateString(adj.date) || localToday();
      // Phase 5: an adjustment books a JE (Dr/Cr inventory vs variance), so it
      // is a posting path too — closed fiscal year / filed tax period must
      // reject it before any write. Previously it had NO period gate at all.
      const { assertPeriodOpen: assertAdjTaxPeriod } = await import('@/modules/tax/engine');
      const adjTaxGate = await assertAdjTaxPeriod(companyId, adjDate, adapter);
      if (!adjTaxGate.open) {
        return { success: false, error: `الفترة الضريبية مغلقة (${adjTaxGate.period.startDate} – ${adjTaxGate.period.endDate}) — لا يمكن ترحيل التسوية بتاريخ داخلها` };
      }
      const { assertAccountingPeriodOpen: assertAdjFiscal } = await import('@/modules/accounting/yearEnd');
      const adjFiscalGate = await assertAdjFiscal(companyId, adjDate, adapter);
      if (!adjFiscalGate.open) {
        return { success: false, error: `السنة المالية ${adjFiscalGate.period.year} مقفلة — لا يمكن ترحيل التسوية بتاريخ داخلها` };
      }
      const tx: Array<{ sql: string; params?: unknown[] }> = [];
      const {
        getValuationMethod, allocateFifoOutflow, buildFifoConsumeStatements,
        buildFifoRestoreStatement,
      } = await import('@/core/utils/valuation');
      const isFifo = (await getValuationMethod(companyId, adapter)) === 'fifo';
      for (const ln of lines) {
        // Ensure stock row exists
        tx.push({
          sql: `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
          params: [companyId, ln.productId, ln.warehouseId],
        });
        // Signed direction: adjustment_in (surplus) vs adjustment_out (shortage).
        tx.push({
          sql: `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::numeric, $6, $7, NOW())`,
          params: [companyId, ln.productId, ln.warehouseId, ln.difference >= 0 ? 'adjustment_in' : 'adjustment_out', Math.abs(ln.difference), `ADJ-${id}`, ln.reason || reason || 'تسوية جرد'],
        });
        // Update stock to actual quantity (per line)
        tx.push({
          sql: `UPDATE stock SET quantity = $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
          params: [ln.actualQty, companyId, ln.productId, ln.warehouseId],
        });
        // FIFO per line (surplus layer / shortage consumption), partial-tolerant.
        if (ln.difference !== 0 && isFifo) {
          if (ln.difference > 0) {
            const stmt = buildFifoRestoreStatement(companyId, {
              productId: ln.productId, warehouseId: ln.warehouseId, qty: ln.difference, unitCost: ln.unitCost,
              receivedDate: adjDate, sourceRef: `ADJ-${id}`,
            });
            if (stmt) tx.push({ sql: stmt.sql, params: stmt.params as unknown[] });
          } else {
            const alloc = await allocateFifoOutflow(
              companyId, [{ productId: ln.productId, baseQty: Math.abs(ln.difference) }], adapter, { partial: true }
            );
            if (alloc.success) {
              for (const s of buildFifoConsumeStatements(companyId, alloc.consumptions)) {
                tx.push({ sql: s.sql, params: (s.params ?? []) as unknown[] });
              }
            }
          }
        }
      }
      // ONE aggregated balanced JE: Dr inventory Σ surplus / Cr surplus;
      // Dr shortage Σ shortage / Cr inventory; reference ADJ-<id>.
      const { buildMultiStockAdjustmentPostingStatements } = await import('@/core/utils/journalEntryGenerator');
      const je = await buildMultiStockAdjustmentPostingStatements(companyId, {
        id, reason, date: adjDate,
        lines: lines.map((l) => ({ product: l.productName, productName: l.productName, difference: l.difference, unitCost: l.unitCost })),
      });
      if (!je.success) return { success: false, error: je.error };
      for (const s of je.statements) tx.push({ sql: s.sql, params: s.params as unknown[] });
      // Flip status
      tx.push({
        sql: `UPDATE stock_adjustments SET status = 'posted', posted_at = NOW(), updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid`,
        params: [id, companyId, safeUserId(_userId)],
      });
      const result = await adapter.transaction(tx);
      return result.success ? { success: true } : { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteStockAdjustment(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        return surface.deleteStockAdjustment({ id });
      }

      const adapter = await getDbAdapter();
      return adapter.query('DELETE FROM stock_adjustments WHERE id = $1 AND company_id = $2', [id, companyId]);
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Categories ───────────────────────────────────────────────────────────
  async getCategories(companyId: string): Promise<{ success: boolean; data?: ProductCategory[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getCategories({});
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapRows<ProductCategory>(res.rows || []) };
      }

      const adapter = await getDbAdapter();
      const result = await adapter.query(
        'SELECT * FROM product_categories WHERE company_id = $1 ORDER BY name',
        [companyId]
      );
      if (result.success) {
        return { success: true, data: mapRows<ProductCategory>(result.rows) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createProductCategory(data: Omit<ProductCategory, 'id'>): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createProductCategorySchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      // Phase-80: typed insert on desktop.
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.createProductCategory) return { success: false, error: 'RPC unavailable' };
        const res = await surface.createProductCategory({ name: data.name, parentId: data.parentId ?? null });
        if (!res.success || !res.rows?.[0]) return { success: false, error: res.error };
        return { success: true, id: res.rows[0].id as string };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        'INSERT INTO product_categories (company_id, name, parent_id) VALUES ($1, $2, $3) RETURNING id',
        [data.companyId, data.name, data.parentId ?? null]
      );
      if (result.success && result.rows?.[0]) {
        return { success: true, id: result.rows[0].id };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateProductCategory(id: string, companyId: string, data: Partial<ProductCategory>): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Phase-80: typed partial update on desktop (no-op when nothing changed).
      if (isElectronPg()) {
        if (data.name === undefined && data.parentId === undefined) return { success: true };
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.updateProductCategory) return { success: false, error: 'RPC unavailable' };
        const res = await surface.updateProductCategory({ id, name: data.name, parentId: data.parentId });
        return { success: res.success, error: res.error };
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const params: unknown[] = [];
      let idx = 1;
      if (data.name !== undefined) { fields.push(`name = $${idx++}`); params.push(data.name); }
      if (data.parentId !== undefined) { fields.push(`parent_id = $${idx++}`); params.push(data.parentId); }
      if (fields.length === 0) return { success: true };
      params.push(id);
      params.push(companyId);
      return adapter.query(
        `UPDATE product_categories SET ${fields.join(', ')} WHERE id = $${idx++} AND company_id = $${idx}`,
        params
      );
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteProductCategory(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface) return { success: false, error: 'RPC unavailable' };
        return surface.deleteProductCategory({ id });
      }

      const adapter = await getDbAdapter();
      const result = await adapter.query('DELETE FROM product_categories WHERE id = $1 AND company_id = $2', [id, companyId]);
      return result.success ? { success: true } : { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Dashboard KPIs ────────────────────────────────────────────────────────────
  async getInventoryKpis(companyId: string): Promise<{
    success: boolean;
    data?: {
      stockValue: number;
      lowStockItems: number;
      warehouseCount: number;
      stockMovementsCount: number;
    };
    error?: string;
  }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      // Phase-80: one aggregates RPC on desktop (four scalar subqueries).
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.inventory : undefined;
        if (!surface?.getInventoryKpisAggregates) return { success: false, error: 'RPC unavailable' };
        const res = await surface.getInventoryKpisAggregates({});
        if (!res.success) return { success: false, error: res.error };
        const row = (res.rows?.[0] || {}) as Record<string, unknown>;
        return {
          success: true,
          data: {
            stockValue: Number(row.stock_value || 0),
            lowStockItems: Number(row.low_stock_items || 0),
            warehouseCount: Number(row.warehouse_count || 0),
            stockMovementsCount: Number(row.stock_movements_count || 0),
          },
        };
      }
      const adapter = await getDbAdapter();
      const [stockResult, lowStockResult, whResult, movResult] = await Promise.all([
        adapter.query<{ total: string | number }>(
          `SELECT COALESCE(SUM(s.quantity * p.cost_price), 0) AS total
             FROM stock s
             JOIN products p ON s.product_id = p.id
            WHERE p.company_id = $1 AND p.is_active = true`,
          [companyId],
        ),
        adapter.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt
             FROM stock s
             JOIN products p ON s.product_id = p.id
            WHERE p.company_id = $1 AND p.is_active = true
              AND s.min_stock_alert IS NOT NULL
              AND s.quantity <= s.min_stock_alert`,
          [companyId],
        ),
        adapter.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM warehouses WHERE company_id = $1`,
          [companyId],
        ),
        adapter.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM stock_movements WHERE company_id = $1`,
          [companyId],
        ),
      ]);
      return {
        success: true,
        data: {
          stockValue: Number(stockResult.rows?.[0]?.total || 0),
          lowStockItems: Number(lowStockResult.rows?.[0]?.cnt || 0),
          warehouseCount: Number(whResult.rows?.[0]?.cnt || 0),
          stockMovementsCount: Number(movResult.rows?.[0]?.cnt || 0),
        },
      };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },
};

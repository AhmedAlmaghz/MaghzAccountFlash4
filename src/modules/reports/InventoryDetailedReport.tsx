import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FileSpreadsheet, FileDown, RotateCcw, Filter, Boxes, AlertTriangle } from 'lucide-react';
import { Card, Button, PageHeader, DynamicTable } from '@/core/ui/components';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { useAppStore } from '@/core/store';
import { getDbAdapter } from '@/core/database/adapters';
import { exportReportExcel, exportReportPdf, useReportBranding, type ReportColumnDef, type ReportSpec } from '@/core/reports';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useFormatters } from '@/core/utils/useFormatters';
import { usePermission } from '@/modules/auth/hooks/usePermission';

/**
 * Detailed inventory report — one row per (product × warehouse) stock entry
 * with product fields, stock levels, valuation, and in/out movement totals.
 * Built against the real schema (stock, products, warehouses, stock_movements).
 */
interface InventoryDetailRow {
  id: string;
  productCode: string;
  productNameAr: string;
  productNameEn: string | null;
  barcode: string | null;
  sku: string | null;
  unit: string;
  warehouseName: string;
  quantity: number;
  minStockAlert: number | null;
  reorderPoint: number | null;
  costPrice: number;
  stockValue: number;
  totalIn: number;
  totalOut: number;
  movementCount: number;
  isLowStock: boolean;
  isActive: boolean;
}

export const InventoryDetailedReport: React.FC = () => {
  const { t } = useTranslation();
  const canView = usePermission('reports.view');
  const canExport = usePermission('reports.export');
  const activeCompany = useAppStore((s) => s.activeCompany);
  const branding = useReportBranding();
  const direction = useAppStore((s) => s.language) === 'en' ? 'ltr' : 'rtl';
  const { formatCurrency } = useFormatters(activeCompany?.id || '');

  const [rows, setRows] = useState<InventoryDetailRow[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [productFilter, setProductFilter] = useState('');
  const [warehouseFilter, setWarehouseFilter] = useState('');
  const [lowOnly, setLowOnly] = useState(false);
  const [showFilters, setShowFilters] = useState(false);

  const load = useCallback(async () => {
    if (!activeCompany?.id) return;
    setIsLoading(true);
    try {
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT s.id,
                p.code AS product_code,
                p.name_ar AS product_name_ar,
                p.name_en AS product_name_en,
                p.barcode,
                p.sku,
                p.unit,
                p.cost_price,
                p.is_active,
                p.min_stock AS product_min_stock,
                p.reorder_point,
                w.name AS warehouse_name,
                s.quantity,
                s.min_stock_alert,
                COALESCE(m.total_in, 0) AS total_in,
                COALESCE(m.total_out, 0) AS total_out,
                COALESCE(m.movement_count, 0) AS movement_count
           FROM stock s
           JOIN products p ON p.id = s.product_id AND p.company_id = $1::uuid
           LEFT JOIN warehouses w ON w.id = s.warehouse_id AND w.company_id = $1::uuid
           LEFT JOIN (
             SELECT sm.product_id, sm.warehouse_id,
                    SUM(CASE WHEN sm.type = 'in' THEN sm.quantity ELSE 0 END) AS total_in,
                    SUM(CASE WHEN sm.type = 'out' THEN sm.quantity ELSE 0 END) AS total_out,
                    COUNT(*)::int AS movement_count
               FROM stock_movements sm
              WHERE sm.company_id = $1::uuid
              GROUP BY sm.product_id, sm.warehouse_id
           ) m ON m.product_id = s.product_id AND m.warehouse_id = s.warehouse_id
          WHERE s.company_id = $1::uuid
          ORDER BY p.name_ar ASC, w.name ASC`,
        [activeCompany.id]
      );
      const dbRows = (result.rows || []) as Record<string, unknown>[];
      const mapped: InventoryDetailRow[] = dbRows.map((r) => {
        const quantity = Number(r.quantity) || 0;
        const costPrice = Number(r.cost_price) || 0;
        const minStockAlert = r.min_stock_alert !== null && r.min_stock_alert !== undefined ? Number(r.min_stock_alert) : (r.product_min_stock !== null && r.product_min_stock !== undefined ? Number(r.product_min_stock) : null);
        return {
          id: String(r.id),
          productCode: String(r.product_code ?? ''),
          productNameAr: String(r.product_name_ar ?? ''),
          productNameEn: r.product_name_en ? String(r.product_name_en) : null,
          barcode: r.barcode ? String(r.barcode) : null,
          sku: r.sku ? String(r.sku) : null,
          unit: String(r.unit ?? 'piece'),
          warehouseName: String(r.warehouse_name ?? ''),
          quantity,
          minStockAlert,
          reorderPoint: r.reorder_point !== null && r.reorder_point !== undefined ? Number(r.reorder_point) : null,
          costPrice,
          stockValue: quantity * costPrice,
          totalIn: Number(r.total_in) || 0,
          totalOut: Number(r.total_out) || 0,
          movementCount: Number(r.movement_count) || 0,
          isLowStock: minStockAlert !== null ? quantity <= minStockAlert : quantity <= 0,
          isActive: Boolean(r.is_active),
        };
      });
      setRows(mapped);
    } catch {
      setRows([]);
    } finally {
      setIsLoading(false);
    }
  }, [activeCompany?.id]);

  useEffect(() => { void load(); }, [load]);

  const filtered = useMemo(() => {
    const q = productFilter.trim().toLowerCase();
    const w = warehouseFilter.trim().toLowerCase();
    return rows.filter((r) => {
      const name = `${r.productNameAr} ${r.productNameEn ?? ''} ${r.productCode} ${r.barcode ?? ''} ${r.sku ?? ''}`.toLowerCase();
      if (q && !name.includes(q)) return false;
      if (w && !r.warehouseName.toLowerCase().includes(w)) return false;
      if (lowOnly && !r.isLowStock) return false;
      return true;
    });
  }, [rows, productFilter, warehouseFilter, lowOnly]);

  const totals = useMemo(() => filtered.reduce((acc, r) => {
    acc.quantity += r.quantity; acc.stockValue += r.stockValue; acc.totalIn += r.totalIn; acc.totalOut += r.totalOut;
    acc.lowCount += r.isLowStock ? 1 : 0; acc.count += 1; return acc;
  }, { quantity: 0, stockValue: 0, totalIn: 0, totalOut: 0, lowCount: 0, count: 0 }), [filtered]);

  const resetFilters = () => { setProductFilter(''); setWarehouseFilter(''); setLowOnly(false); };

  const reportColumns = useMemo<ReportColumnDef[]>(() => [
    { key: 'productCode', header: t('inventory.product.code', { default: 'الكود' }) },
    { key: 'productNameAr', header: t('inventory.products.nameAr', { default: 'الاسم (عربي)' }) },
    { key: 'productNameEn', header: t('inventory.products.nameEn', { default: 'الاسم (إنجليزي)' }) },
    { key: 'barcode', header: t('inventory.product.barcode', { default: 'الباركود' }) },
    { key: 'warehouseName', header: t('inventory.warehouse.title', { default: 'المخزن' }) },
    { key: 'unit', header: t('common.unit', { default: 'الوحدة' }) },
    { key: 'quantity', header: t('inventory.stock.quantity', { default: 'الكمية' }), format: 'number', align: 'end' },
    { key: 'minStockAlert', header: t('inventory.stock.minStock', { default: 'حد الطلب' }), format: 'number', align: 'end' },
    { key: 'costPrice', header: t('inventory.product.costPrice', { default: 'سعر التكلفة' }), format: 'money', align: 'end' },
    { key: 'stockValue', header: t('reports.stockValue', { default: 'قيمة المخزون' }), format: 'money', align: 'end' },
    { key: 'totalIn', header: t('reports.totalIn', { default: 'إجمالي الوارد' }), format: 'number', align: 'end' },
    { key: 'totalOut', header: t('reports.totalOut', { default: 'إجمالي الصادر' }), format: 'number', align: 'end' },
    { key: 'movementCount', header: t('reports.movementCount', { default: 'عدد الحركات' }), format: 'number', align: 'end' },
  ], [t]);

  const buildSpec = useCallback((): ReportSpec => ({
    branding, columns: reportColumns, rows: filtered.map((r) => ({ ...r })),
    totals: { label: t('common.total', { default: 'الإجمالي' }), values: { quantity: totals.quantity, stockValue: totals.stockValue, totalIn: totals.totalIn, totalOut: totals.totalOut } },
    meta: { title: t('reports.inventoryDetailed.title', { default: 'تقرير المخازن المفصّل' }), subtitle: activeCompany?.name, direction },
    filename: `inventory_detailed_${new Date().toISOString().slice(0, 10)}`,
  }), [t, activeCompany?.name, branding, direction, reportColumns, filtered, totals]);

  const tableColumns = useMemo(() => [
    { key: 'productNameAr', header: t('inventory.products.nameAr', { default: 'المنتج' }), mobile: 'title' as const, render: (r: InventoryDetailRow) => <div><div className="font-semibold">{r.productNameAr}</div><div className="text-xs text-zinc-500">{r.productCode}</div></div> },
    { key: 'warehouseName', header: t('inventory.warehouse.title', { default: 'المخزن' }) },
    { key: 'quantity', header: t('inventory.stock.quantity', { default: 'الكمية' }), align: 'right' as const, render: (r: InventoryDetailRow) => <span className={r.isLowStock ? 'text-rose-600 font-bold' : ''}>{r.quantity} {r.unit}</span> },
    { key: 'minStockAlert', header: t('inventory.stock.minStock', { default: 'حد الطلب' }), align: 'right' as const, render: (r: InventoryDetailRow) => r.minStockAlert ?? '—' },
    { key: 'costPrice', header: t('inventory.product.costPrice', { default: 'سعر التكلفة' }), align: 'right' as const, render: (r: InventoryDetailRow) => formatCurrency(r.costPrice) },
    { key: 'stockValue', header: t('reports.stockValue', { default: 'قيمة المخزون' }), align: 'right' as const, render: (r: InventoryDetailRow) => formatCurrency(r.stockValue) },
    { key: 'totalIn', header: t('reports.totalIn', { default: 'وارد' }), align: 'right' as const },
    { key: 'totalOut', header: t('reports.totalOut', { default: 'صادر' }), align: 'right' as const },
    { key: 'isLowStock', header: t('reports.lowStock', { default: 'منخفض' }), render: (r: InventoryDetailRow) => r.isLowStock ? <AlertTriangle size={14} className="text-rose-600" /> : '—' },
  ], [t, formatCurrency]);

  if (!canView) return <EmptyState title={t('reports.noPermission', { default: 'لا تملك صلاحية عرض التقارير' })} />;

  return (
    <div className="space-y-6" dir={direction}>
      <PageHeader
        title={t('reports.inventoryDetailed.title', { default: 'تقرير المخازن المفصّل' })}
        subtitle={t('reports.inventoryDetailed.desc', { default: 'تفاصيل كل منتج في كل مخزن مع الكميات والقيمة والحركات' })}
        actions={canExport ? (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" leftIcon={<FileSpreadsheet size={16} />} onClick={() => exportReportExcel(buildSpec())}>{t('common.excel', { default: 'Excel' })}</Button>
            <Button size="sm" variant="outline" leftIcon={<FileDown size={16} />} onClick={() => exportReportPdf(buildSpec())}>{t('common.pdf', { default: 'PDF' })}</Button>
          </div>
        ) : null}
      />
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi label={t('reports.items', { default: 'عدد الأصناف' })} value={String(totals.count)} />
        <Kpi label={t('inventory.stock.quantity', { default: 'إجمالي الكمية' })} value={String(totals.quantity)} />
        <Kpi label={t('reports.stockValue', { default: 'قيمة المخزون' })} value={formatCurrency(totals.stockValue)} />
        <Kpi label={t('reports.lowStock', { default: 'منخفض' })} value={String(totals.lowCount)} />
      </div>
      <Card className="p-4">
        <div className="flex items-center justify-between mb-3">
          <button type="button" className="inline-flex items-center gap-2 text-sm font-semibold" onClick={() => setShowFilters((v) => !v)}><Filter size={16} />{t('common.filter', { default: 'فلترة' })}</button>
          <Button size="sm" variant="ghost" leftIcon={<RotateCcw size={14} />} onClick={resetFilters}>{t('table.reset', { default: 'إعادة ضبط' })}</Button>
        </div>
        {showFilters && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('inventory.products.nameAr', { default: 'المنتج' })}</span><input value={productFilter} onChange={(e) => setProductFilter(e.target.value)} placeholder={t('common.search', { default: 'بحث' })} className="form-control w-full" /></label>
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('inventory.warehouse.title', { default: 'المخزن' })}</span><input value={warehouseFilter} onChange={(e) => setWarehouseFilter(e.target.value)} placeholder={t('common.search', { default: 'بحث' })} className="form-control w-full" /></label>
            <label className="inline-flex items-center gap-2 text-sm mt-5"><input type="checkbox" checked={lowOnly} onChange={(e) => setLowOnly(e.target.checked)} />{t('reports.lowStock', { default: 'منخفض فقط' })}</label>
          </div>
        )}
      </Card>
      <Card className="p-0">
        {isLoading ? <div className="p-6 text-sm text-zinc-500">{t('common.loading', { default: 'جارٍ التحميل…' })}</div>
          : filtered.length === 0 ? <EmptyState icon="inbox" title={t('common.noData', { default: 'لا توجد بيانات' })} />
            : <DynamicTable tableKey="reports.inventoryDetailed" data={filtered} columns={tableColumns} keyExtractor={(r) => r.id} />}
      </Card>
      {filtered.length > 0 && (
        <Card className="p-4">
          <div className="flex items-center gap-2 mb-3 font-semibold"><Boxes size={16} />{t('common.total', { default: 'الإجمالي' })}</div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
            <Total label={t('inventory.stock.quantity', { default: 'الكمية' })} value={String(totals.quantity)} />
            <Total label={t('reports.stockValue', { default: 'قيمة المخزون' })} value={formatCurrency(totals.stockValue)} />
            <Total label={t('reports.totalIn', { default: 'وارد' })} value={String(totals.totalIn)} />
            <Total label={t('reports.totalOut', { default: 'صادر' })} value={String(totals.totalOut)} />
          </div>
        </Card>
      )}
    </div>
  );
};

function Kpi({ label, value }: { label: string; value: string }) { return <Card className="p-3"><div className="text-xs text-zinc-500">{label}</div><div className="text-lg font-bold tabular-nums">{value}</div></Card>; }
function Total({ label, value }: { label: string; value: string }) { return <div><div className="text-xs text-zinc-500">{label}</div><div className="font-semibold tabular-nums">{value}</div></div>; }

export default InventoryDetailedReport;

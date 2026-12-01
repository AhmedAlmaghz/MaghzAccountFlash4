import React, { useState, useMemo, useCallback } from 'react';
import {
  Plus, CheckSquare, BookOpen, Printer, Download, Pencil, Search, X,
  TrendingUp, TrendingDown, Layers, Package, ClipboardList,
  ArrowUpCircle, ArrowDownCircle, Clock, Calculator, Warehouse,
  Sparkles, Save, Trash2, SlidersHorizontal,
} from 'lucide-react';
import { Card, Button, Modal, Input, Table, PageHeader } from '@/core/ui/components';
import { ActionButtons } from '@/core/ui/components/ActionButtons';
import { StatusBadge } from '@/core/ui/components/StatusBadge';
import { ConfirmDialog } from '@/core/ui/components/ConfirmDialog';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { ProductSelect, WarehouseSelect } from '@/core/ui/components/smart';
import { useStockAdjustments, useStockDetailed } from '../hooks/useInventory';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { useTranslation } from '@/core/i18n/useTranslation';
import { logAudit } from '@/core/utils/auditLogger';
import { useToastStore } from '@/core/store/toastStore';
import { exportToExcel, exportToPDF } from '@/core/utils/exportEngine';
import { useDocumentSequence } from '@/core/utils/useDocumentSequence';
import { useFormatters } from '@/core/utils/useFormatters';
import { toDateString } from '@/core/utils/mapPgRow';
import type { Product, StockAdjustment, StockAdjustmentLine, StockItem } from '../types';
import { Can } from '@/core/ui/components/PermissionGate';

const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const round4 = (value: number): number => Math.round(value * 10000) / 10000;

const numOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const today = (): string => toDateString(new Date()) || '';

const emptyLine = (warehouseId = ''): StockAdjustmentLine => ({
  productId: '',
  warehouseId: warehouseId || undefined,
  systemQty: 0,
  actualQty: 0,
  difference: 0,
  unitCost: 0,
});

function effectiveWarehouseId(line: StockAdjustmentLine, headerWarehouseId: string): string {
  return line.warehouseId || headerWarehouseId || '';
}

function findStockRow(
  stockItems: StockItem[],
  productId: string,
  warehouseId: string
): StockItem | undefined {
  if (!productId || !warehouseId) return undefined;
  return stockItems.find((s) => s.productId === productId && s.warehouseId === warehouseId);
}

function resolveSystemQty(
  stockItems: StockItem[],
  productId: string,
  warehouseId: string
): number | null {
  if (!productId || !warehouseId) return null;
  if (stockItems.length === 0) return null; // data not loaded yet; keep stored value
  const row = findStockRow(stockItems, productId, warehouseId);
  return row ? num(row.quantity) : 0;
}

function resolveUnitCost(
  stockItems: StockItem[],
  productsById: Map<string, Product>,
  productId: string,
  warehouseId: string,
  product?: Product
): number | null {
  if (!productId) return null;
  const stockCost = numOrNull(findStockRow(stockItems, productId, warehouseId)?.costPrice);
  if (stockCost !== null) return stockCost;
  const knownProduct = product ?? productsById.get(productId);
  const productCost = numOrNull(knownProduct?.costPrice);
  if (productCost !== null) return productCost;
  return null;
}

function syncLine(
  line: StockAdjustmentLine,
  warehouseId: string,
  stockItems: StockItem[],
  productsById: Map<string, Product>,
  product?: Product,
  resetActual = false
): StockAdjustmentLine {
  const lineWarehouseId = effectiveWarehouseId(line, warehouseId);
  const systemQty = resolveSystemQty(stockItems, line.productId, lineWarehouseId) ?? num(line.systemQty);
  const actualQty = resetActual ? systemQty : num(line.actualQty ?? systemQty);
  const unitCost =
    resolveUnitCost(stockItems, productsById, line.productId, lineWarehouseId, product) ??
    num(line.unitCost);

  return {
    ...line,
    warehouseId: lineWarehouseId || undefined,
    systemQty,
    actualQty,
    difference: round4(actualQty - systemQty),
    unitCost,
  };
}

function adjustmentTotals(lines: StockAdjustmentLine[]) {
  const valid = lines.filter((l) => l.productId);
  const sumSystem = valid.reduce((s, l) => s + num(l.systemQty), 0);
  const sumActual = valid.reduce((s, l) => s + num(l.actualQty), 0);
  const surplusQty = valid.reduce((s, l) => s + Math.max(0, num(l.difference)), 0);
  const shortageQty = valid.reduce((s, l) => s + Math.max(0, -num(l.difference)), 0);
  const surplusValue = valid.reduce((s, l) => s + Math.max(0, num(l.difference)) * num(l.unitCost), 0);
  const shortageValue = valid.reduce((s, l) => s + Math.max(0, -num(l.difference)) * num(l.unitCost), 0);
  return {
    lineCount: valid.length,
    systemQty: sumSystem,
    actualQty: sumActual,
    difference: round4(sumActual - sumSystem),
    surplusQty,
    shortageQty,
    surplusValue,
    shortageValue,
    netVarianceValue: surplusValue - shortageValue,
  };
}

export const StockAdjustmentPage: React.FC = () => {
  const { t } = useTranslation();
  const addToast = useToastStore((s) => s.addToast);
  const activeCompany = useAppStore((state) => state.activeCompany);
  const user = useAuthStore((state) => state.user);
  const companyId = activeCompany?.id || '';
  const {
    adjustments, isLoading, create, update, approve, post, remove, reload,
  } = useStockAdjustments(companyId);
  const { stock: stockItems, isLoading: stockLoading } = useStockDetailed(companyId);
  const { getNextNumber } = useDocumentSequence();
  const { formatCurrency, formatNumber, formatDate } = useFormatters(companyId);

  const [isOpen, setIsOpen] = useState(false);
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [form, setForm] = useState<Partial<StockAdjustment>>({
    date: today(),
    status: 'draft',
  });
  // Multi-line (تسوية مخزنية بأكثر من صنف). `lines[]` drives stock + posting.
  const [lines, setLines] = useState<StockAdjustmentLine[]>([]);
  const [productsById, setProductsById] = useState<Map<string, Product>>(() => new Map());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [postingId, setPostingId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [confirmPost, setConfirmPost] = useState<string | null>(null);
  const [confirmApprove, setConfirmApprove] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [saving, setSaving] = useState(false);

  const headerWarehouseId = form.warehouseId || '';

  const filtered = useMemo(() => {
    const term = search.toLowerCase().trim();
    return adjustments.filter((a) => {
      if (statusFilter && a.status !== statusFilter) return false;
      if (!term) return true;
      return (
        a.productName?.toLowerCase().includes(term) ||
        a.productCode?.toLowerCase().includes(term) ||
        a.reason?.toLowerCase().includes(term) ||
        a.warehouseName?.toLowerCase().includes(term) ||
        a.adjustmentNumber?.toLowerCase().includes(term)
      );
    });
  }, [adjustments, search, statusFilter]);

  const stats = useMemo(() => {
    const total = adjustments.length;
    const draft = adjustments.filter((a) => a.status === 'draft').length;
    const approved = adjustments.filter((a) => a.status === 'approved').length;
    const posted = adjustments.filter((a) => a.status === 'posted').length;
    const positive = adjustments.filter((a) => Number(a.difference) > 0).reduce((s, a) => s + Number(a.difference), 0);
    const negative = adjustments.filter((a) => Number(a.difference) < 0).reduce((s, a) => s + Math.abs(Number(a.difference)), 0);
    return { total, draft, approved, posted, positive, negative };
  }, [adjustments]);

  const totals = useMemo(() => adjustmentTotals(lines), [lines]);
  const hasFilters = !!(search || statusFilter);

  const resetForm = useCallback(() => {
    setForm({ date: today(), status: 'draft' });
  }, []);

  const closeCreateModal = useCallback(() => {
    setIsOpen(false);
    resetForm();
    setLines([]);
  }, [resetForm]);

  const closeEditModal = useCallback(() => {
    setIsEditOpen(false);
    setEditingId(null);
    resetForm();
    setLines([]);
  }, [resetForm]);

  // ─── Line operations (system qty + unit cost auto-fill; difference auto-computed) ───

  const updateLine = useCallback((idx: number, patch: Partial<StockAdjustmentLine>) => {
    setLines((prev) =>
      prev.map((l, i) => {
        if (i !== idx) return l;
        const merged = { ...l, ...patch };
        if (!merged.productId) {
          return { ...merged, productId: '', systemQty: 0, actualQty: 0, difference: 0, unitCost: 0 };
        }
        const systemQty = num(merged.systemQty);
        const actualQty = num(merged.actualQty);
        return {
          ...merged,
          systemQty,
          actualQty,
          difference: round4(actualQty - systemQty),
          unitCost: num(merged.unitCost),
        };
      })
    );
  }, []);

  const addLine = useCallback(() => {
    setLines((prev) => [...prev, emptyLine(headerWarehouseId)]);
  }, [headerWarehouseId]);

  const removeLine = useCallback((idx: number) => {
    setLines((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      return next.length > 0 ? next : [emptyLine(headerWarehouseId)];
    });
  }, [headerWarehouseId]);

  const setLineProduct = useCallback((idx: number, product: Product) => {
    const nextProducts = new Map(productsById);
    nextProducts.set(product.id, product);
    setProductsById(nextProducts);
    setLines((prev) =>
      prev.map((l, i) => {
        if (i !== idx) return l;
        const warehouseId = effectiveWarehouseId(l, headerWarehouseId);
        return syncLine(
          {
            ...l,
            productId: product.id,
            productName: product.nameAr,
            productCode: product.code,
            actualQty: 0,
          },
          warehouseId,
          stockItems,
          nextProducts,
          product,
          true
        );
      })
    );
  }, [productsById, headerWarehouseId, stockItems]);

  const handleWarehouseChange = useCallback((warehouseId: string | null) => {
    const wid = warehouseId || '';
    setForm((prev) => ({ ...prev, warehouseId: wid || undefined }));
    setLines((prev) =>
      prev.map((l) => syncLine(l, wid, stockItems, productsById))
    );
  }, [stockItems, productsById]);

  const openCreate = useCallback(async () => {
    if (!activeCompany) return;
    resetForm();
    setLines([emptyLine('')]);
    if (activeCompany.id) {
      const seq = await getNextNumber('stock_adjustment', activeCompany.id);
      if (seq?.number) setForm((prev) => ({ ...prev, adjustmentNumber: seq.number }));
    }
    setIsOpen(true);
  }, [activeCompany, getNextNumber, resetForm]);

  const openEdit = useCallback((adj: StockAdjustment) => {
    const headerWarehouse = adj.warehouseId || '';
    setForm({
      date: toDateString(adj.date) || today(),
      adjustmentNumber: adj.adjustmentNumber,
      productId: adj.productId,
      warehouseId: adj.warehouseId,
      systemQty: adj.systemQty,
      actualQty: adj.actualQty,
      difference: adj.difference,
      reason: adj.reason,
      unitCost: adj.unitCost,
      status: adj.status,
    });
    const sourceLines: StockAdjustmentLine[] =
      adj.lines && adj.lines.length > 0
        ? adj.lines
        : adj.productId
          ? [{
              productId: adj.productId,
              warehouseId: adj.warehouseId,
              systemQty: adj.systemQty,
              actualQty: adj.actualQty,
              difference: adj.difference,
              unitCost: adj.unitCost,
              reason: adj.reason,
            }]
          : [];
    const nextLines = sourceLines
      .filter((l) => l.productId)
      .map((l) =>
        syncLine(
          l,
          l.warehouseId || headerWarehouse,
          stockItems,
          productsById
        )
      );
    setLines(nextLines.length > 0 ? nextLines : [emptyLine(headerWarehouse)]);
    setEditingId(adj.id);
    setIsEditOpen(true);
  }, [stockItems, productsById]);

  // ─── Save / lifecycle ───────────────────────────────────────────────────────

  const buildPayloadLines = useCallback((currentLines: StockAdjustmentLine[], warehouseId: string) => {
    return currentLines
      .filter((l) => l.productId)
      .map((l) => {
        const sys = num(l.systemQty);
        const act = num(l.actualQty);
        const lineWarehouseId = l.warehouseId || warehouseId || undefined;
        return {
          productId: l.productId,
          warehouseId: lineWarehouseId,
          systemQty: sys,
          actualQty: act,
          difference: round4(act - sys),
          unitCost: num(l.unitCost),
          reason: l.reason || undefined,
        };
      })
      .filter((l) => l.productId && (l.warehouseId || warehouseId));
  }, []);

  const handleAdd = async () => {
    if (!activeCompany) return;
    const warehouseId = headerWarehouseId;
    const payloadLines = buildPayloadLines(lines, warehouseId);
    if (payloadLines.length === 0) {
      addToast('error', t('inventory.adjustment.selectProduct'));
      return;
    }
    if (!warehouseId && !payloadLines.some((l) => l.warehouseId)) {
      addToast('error', t('inventory.adjustment.selectWarehouse'));
      return;
    }
    setSaving(true);
    try {
      const sys = payloadLines.reduce((s, l) => s + l.systemQty, 0);
      const act = payloadLines.reduce((s, l) => s + l.actualQty, 0);
      const diff = round4(act - sys);
      const result = await create({
        companyId: activeCompany.id,
        date: form.date || today(),
        adjustmentNumber: form.adjustmentNumber || '',
        productId: payloadLines[0]?.productId,
        warehouseId: warehouseId || payloadLines[0]?.warehouseId || undefined,
        systemQty: sys,
        actualQty: act,
        difference: diff,
        reason: form.reason || '',
        status: 'draft',
        unitCost: payloadLines[0]?.unitCost ?? 0,
        lines: payloadLines,
      });
      if (result?.success) {
        addToast('success', t('inventory.adjustment.created'));
        closeCreateModal();
      } else {
        addToast('error', result?.error || t('common.error'));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleUpdate = async () => {
    if (!editingId || !activeCompany) return;
    const warehouseId = headerWarehouseId;
    const payloadLines = buildPayloadLines(lines, warehouseId);
    if (payloadLines.length === 0) {
      addToast('error', t('inventory.adjustment.selectProduct'));
      return;
    }
    if (!warehouseId && !payloadLines.some((l) => l.warehouseId)) {
      addToast('error', t('inventory.adjustment.selectWarehouse'));
      return;
    }
    setSaving(true);
    try {
      const sys = payloadLines.reduce((s, l) => s + l.systemQty, 0);
      const act = payloadLines.reduce((s, l) => s + l.actualQty, 0);
      const result = await update(editingId, {
        systemQty: sys,
        actualQty: act,
        difference: round4(act - sys),
        reason: form.reason,
        unitCost: payloadLines[0]?.unitCost ?? 0,
        warehouseId: warehouseId || payloadLines[0]?.warehouseId || undefined,
        lines: payloadLines,
      });
      if (result?.success) {
        addToast('success', t('inventory.adjustment.updated'));
        closeEditModal();
      } else {
        addToast('error', result?.error || t('common.error'));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    const result = await remove(id);
    if (result?.success) addToast('success', t('inventory.adjustment.deleted'));
    else addToast('error', result?.error || t('common.error'));
    setConfirmDelete(null);
  };

  const handleApprove = async (id: string) => {
    if (!user?.id) return;
    const result = await approve(id);
    if (result?.success) {
      addToast('success', t('inventory.adjustment.approvedToast'));
      await reload();
    } else addToast('error', result?.error || t('common.error'));
    setConfirmApprove(null);
  };

  const handlePost = async (adj: StockAdjustment) => {
    if (!activeCompany?.id) return;
    setPostingId(adj.id);
    try {
      const result = await post(adj.id);
      if (result?.success) {
        await logAudit({ userId: user?.id || '', action: 'post', tableName: 'stock_adjustments', recordId: adj.id, companyId: activeCompany.id });
        addToast('success', t('inventory.adjustment.posted'));
        await reload();
      } else {
        addToast('error', result?.error || t('common.error'));
      }
    } finally {
      setPostingId(null);
      setConfirmPost(null);
    }
  };

  // ─── Export / print ─────────────────────────────────────────────────────────

  const handleExportExcel = () => {
    exportToExcel(
      filtered,
      [
        { key: 'date', header: t('inventory.date'), width: 12 },
        { key: 'adjustmentNumber', header: t('inventory.adjustment.number'), width: 14 },
        { key: 'productName', header: t('inventory.productName'), width: 22 },
        { key: 'warehouseName', header: t('inventory.warehouse.label'), width: 16 },
        { key: 'systemQty', header: t('inventory.systemQty'), width: 10 },
        { key: 'actualQty', header: t('inventory.actualQty'), width: 10 },
        { key: 'difference', header: t('inventory.difference'), width: 10 },
        { key: 'unitCost', header: t('inventory.costPrice'), width: 12 },
        { key: 'reason', header: t('inventory.reason'), width: 20 },
        { key: 'status', header: t('inventory.status'), width: 10 },
      ],
      `stock-adjustments-${today()}`,
    );
  };

  const handleExportPDF = () => {
    exportToPDF(
      filtered,
      [
        { key: 'date', header: t('inventory.date') },
        { key: 'adjustmentNumber', header: t('inventory.adjustment.number') },
        { key: 'productName', header: t('inventory.productName') },
        { key: 'warehouseName', header: t('inventory.warehouse.label') },
        { key: 'systemQty', header: t('inventory.systemQty') },
        { key: 'actualQty', header: t('inventory.actualQty') },
        { key: 'difference', header: t('inventory.difference') },
        { key: 'unitCost', header: t('inventory.costPrice') },
        { key: 'reason', header: t('inventory.reason') },
      ],
      `stock-adjustments-${today()}`,
      { title: t('inventory.adjustments'), subtitle: activeCompany?.name, rtl: true },
    );
  };

  const handlePrint = () => {
    const html = `<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="UTF-8"><title>${t('inventory.adjustments')}</title>
<style>body{font-family:'Cairo',sans-serif;padding:24px;color:#1e293b}table{width:100%;border-collapse:collapse;font-size:13px}th{background:#4f46e5;color:#fff;padding:10px 12px;border:1px solid #4f46e5}td{border:1px solid #e2e8f0;padding:8px 12px}tr:nth-child(even){background:#f8fafc}.header{text-align:center;margin-bottom:16px}.header h1{font-size:18px;font-weight:700;color:#4f46e5}</style>
</head><body><div class="header"><h1>${t('inventory.adjustments')}</h1><p>${activeCompany?.name || ''}</p></div>
<table><thead><tr><th>${t('inventory.date')}</th><th>${t('inventory.adjustment.number')}</th><th>${t('inventory.productName')}</th><th>${t('inventory.warehouse.label')}</th><th>${t('inventory.systemQty')}</th><th>${t('inventory.actualQty')}</th><th>${t('inventory.difference')}</th><th>${t('inventory.costPrice')}</th><th>${t('inventory.reason')}</th><th>${t('inventory.status')}</th></tr></thead>
<tbody>${filtered.map((a) => `<tr><td>${formatDate(a.date)}</td><td>${a.adjustmentNumber || '-'}</td><td>${a.productName || a.productId || ''}</td><td>${a.warehouseName || a.warehouseId || ''}</td><td>${a.systemQty}</td><td>${a.actualQty}</td><td>${a.difference > 0 ? '+' : ''}${a.difference}</td><td>${a.unitCost ?? ''}</td><td>${a.reason || '-'}</td><td>${a.status}</td></tr>`).join('')}</tbody></table><script>window.print()</script></body></html>`;
    const w = window.open('', '_blank');
    if (w) { w.document.write(html); w.document.close(); }
  };

  return (
    <div className="space-y-5 animate-fade-in">
      <div className="flex flex-col gap-4">
        <PageHeader
          icon={<ClipboardList size={22} />}
          title={t('inventory.adjustments')}
          subtitle={t('inventory.page.subtitle')}
          actions={
            <Can action="create" module="inventory">
              <Button variant="primary" leftIcon={<Plus size={16} />} onClick={openCreate} className="shadow-sm">
                {t('inventory.newAdjustment')}
              </Button>
            </Can>
          }
        />

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <Card className="p-4 flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold tracking-wider uppercase text-slate-500">{t('inventory.transactions.total')}</p>
              <p className="text-2xl font-bold text-slate-900 dark:text-slate-50 tabular-nums">{stats.total}</p>
              <p className="text-xs text-slate-500">{filtered.length} {t('inventory.transactions.visible')}</p>
            </div>
            <div className="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
              <ClipboardList size={18} className="text-slate-600" />
            </div>
          </Card>
          <Card className="p-3 flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold tracking-wider uppercase text-slate-500">{t('inventory.adjustment.draft')}</p>
              <p className="text-xl font-bold text-slate-600 dark:text-slate-300 tabular-nums">{stats.draft}</p>
            </div>
            <div className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
              <Clock size={14} className="text-slate-500" />
            </div>
          </Card>
          <Card className="p-3 flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold tracking-wider uppercase text-blue-600">{t('inventory.adjustment.approved')}</p>
              <p className="text-xl font-bold text-blue-600 tabular-nums">{stats.approved}</p>
            </div>
            <div className="w-8 h-8 rounded-lg bg-blue-50 dark:bg-blue-900/20 flex items-center justify-center">
              <CheckSquare size={14} className="text-blue-600" />
            </div>
          </Card>
          <Card className="p-3 flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold tracking-wider uppercase text-emerald-600">{t('inventory.adjustment.postedLabel')}</p>
              <p className="text-xl font-bold text-emerald-600 tabular-nums">{stats.posted}</p>
            </div>
            <div className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-900/20 flex items-center justify-center">
              <TrendingUp size={14} className="text-emerald-600" />
            </div>
          </Card>
          <Card className="p-3 flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold tracking-wider uppercase text-slate-500">{t('inventory.adjustment.netDifference')}</p>
              <p className="text-sm font-bold tabular-nums flex items-center gap-1">
                <span className="text-emerald-600 flex items-center gap-0.5"><ArrowUpCircle size={12} />{stats.positive}</span>
                <span className="text-slate-300">/</span>
                <span className="text-rose-600 flex items-center gap-0.5"><ArrowDownCircle size={12} />{stats.negative}</span>
              </p>
            </div>
            <div className="w-8 h-10 rounded-lg bg-amber-50 dark:bg-amber-900/20 flex items-center justify-center">
              <Layers size={14} className="text-amber-600" />
            </div>
          </Card>
        </div>

        <Card className="p-3 sm:p-4">
          <div className="flex flex-col xl:flex-row gap-3">
            <div className="relative flex-1">
              <Search size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input
                type="text"
                placeholder={`${t('search')} — ${t('inventory.adjustment.searchHint')}`}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 py-2.5 pr-10 pl-9 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500"
              />
              {search && (
                <button onClick={() => setSearch('')} className="absolute left-2 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400">
                  <X size={14} />
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
                {[
                  { v: '', l: t('all') },
                  { v: 'draft', l: t('inventory.draft') },
                  { v: 'approved', l: t('inventory.approved') },
                  { v: 'posted', l: t('inventory.posted') },
                ].map((o) => (
                  <button
                    key={o.v}
                    onClick={() => setStatusFilter(o.v)}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition ${statusFilter === o.v ? 'bg-white dark:bg-slate-700 shadow-sm border border-slate-200 dark:border-slate-600' : 'text-slate-600 dark:text-slate-400'}`}
                  >
                    {o.l}
                  </button>
                ))}
              </div>
              <div className="h-6 w-px bg-slate-200 dark:bg-slate-700 hidden sm:block" />
              <Button variant="secondary" size="sm" leftIcon={<Printer size={14} />} onClick={handlePrint} className="gap-1.5">
                {t('print.title')}
              </Button>
              <Button variant="secondary" size="sm" leftIcon={<Download size={14} />} onClick={handleExportExcel} className="gap-1.5">
                Excel
              </Button>
              <Button variant="secondary" size="sm" leftIcon={<Download size={14} />} onClick={handleExportPDF} className="gap-1.5">
                PDF
              </Button>
            </div>
          </div>
          {hasFilters && (
            <div className="mt-3 flex items-center gap-2 text-xs text-slate-500">
              <span>{filtered.length} / {adjustments.length} • {search ? `"${search}"` : ''} {statusFilter ? `• ${statusFilter}` : ''}</span>
              <button onClick={() => { setSearch(''); setStatusFilter(''); }} className="text-primary-600 hover:underline font-medium">{t('sales.filter.clearFilters')}</button>
            </div>
          )}
        </Card>
      </div>

      <Card noPadding>
        {filtered.length === 0 && !isLoading ? (
          <div className="py-10">
            <EmptyState icon={hasFilters ? 'search' : 'inbox'} title={hasFilters ? t('common.noResults') : t('inventory.empty.adjustments.title')} description={hasFilters ? t('inventory.adjustment.tryDifferentSearch') : t('inventory.empty.adjustments.description')} />
          </div>
        ) : (
          <Table<StockAdjustment>
            data={filtered}
            columns={[
              {
                key: 'date',
                header: t('inventory.date'),
                width: '110px',
                mobile: 'subtitle' as const,
                render: (row: StockAdjustment) => <span className="font-mono text-xs bg-zinc-100 dark:bg-zinc-800 px-2 py-1 rounded border tabular-nums">{formatDate(row.date)}</span>,
              },
              {
                key: 'adjustmentNumber',
                header: t('inventory.adjustment.number'),
                width: '125px',
                mobile: 'hidden' as const,
                render: (row: StockAdjustment) => row.adjustmentNumber ? <span className="font-mono text-xs font-semibold bg-primary-50 dark:bg-primary-900/20 px-2 py-1 rounded border border-primary-200 dark:border-primary-800">{row.adjustmentNumber}</span> : <span className="text-zinc-400 text-xs">—</span>,
              },
              {
                key: 'productName',
                header: t('inventory.productName'),
                mobile: 'title' as const,
                render: (row: StockAdjustment) => (
                  <div className="min-w-0">
                    <p className="font-medium truncate flex items-center gap-1.5"><Package size={12} className="text-zinc-400 shrink-0" />{row.productName || row.productId}</p>
                    {row.productCode ? <p className="text-xs text-zinc-500 font-mono">{row.productCode}</p> : null}
                    <p className="text-xs text-zinc-500 truncate">{row.warehouseName || ''}</p>
                    {row.lines && row.lines.length > 1 ? <p className="text-xs text-primary-600">{row.lines.length} {t('inventory.adjustment.items')}</p> : null}
                  </div>
                ),
              },
              {
                key: 'systemQty',
                header: t('inventory.systemQty'),
                align: 'right' as const,
                width: '90px',
                render: (row: StockAdjustment) => <span className="tabular-nums text-sm">{formatNumber(row.systemQty)}</span>,
              },
              {
                key: 'actualQty',
                header: t('inventory.actualQty'),
                align: 'right' as const,
                width: '90px',
                render: (row: StockAdjustment) => <span className="tabular-nums text-sm font-medium">{formatNumber(row.actualQty)}</span>,
              },
              {
                key: 'difference',
                header: t('inventory.difference'),
                align: 'right' as const,
                width: '100px',
                render: (row: StockAdjustment) => (
                  <span className={`inline-flex items-center gap-1 font-bold tabular-nums px-2 py-1 rounded-full text-xs border ${row.difference > 0 ? 'bg-emerald-100 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300 border-emerald-200' : row.difference < 0 ? 'bg-rose-100 dark:bg-rose-900/20 text-rose-700 dark:text-rose-300 border-rose-200' : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 border-zinc-200'}`}>
                    {row.difference > 0 ? <TrendingUp size={12} /> : row.difference < 0 ? <TrendingDown size={12} /> : null}
                    {row.difference > 0 ? '+' : ''}{formatNumber(row.difference)}
                  </span>
                ),
              },
              {
                key: 'unitCost',
                header: t('inventory.costPrice'),
                align: 'right' as const,
                width: '110px',
                render: (row: StockAdjustment) => <span className="tabular-nums text-xs">{formatCurrency(num(row.unitCost))}</span>,
              },
              {
                key: 'value',
                header: t('inventory.adjustment.value'),
                align: 'right' as const,
                width: '120px',
                render: (row: StockAdjustment) => <span className="tabular-nums text-xs font-semibold">{formatCurrency(Math.abs(num(row.difference)) * num(row.unitCost))}</span>,
              },
              {
                key: 'status',
                header: t('inventory.status'),
                width: '110px',
                mobile: 'status' as const,
                render: (row: StockAdjustment) => <StatusBadge status={row.status} />,
              },
              {
                key: 'actions',
                header: '',
                width: '150px',
                mobile: 'actions' as const,
                render: (row: StockAdjustment) => (
                  <div className="flex items-center gap-1">
                    {row.status === 'draft' && (
                      <>
                        <Can action="edit" module="inventory">
                          <Button size="sm" variant="ghost" onClick={() => openEdit(row)} title={t('edit')} className="h-7 w-7 p-0">
                            <Pencil size={13} className="text-amber-600" />
                          </Button>
                        </Can>
                        <Button size="sm" variant="ghost" onClick={() => setConfirmApprove(row.id)} title={t('inventory.approve')} className="h-7 w-7 p-0">
                          <CheckSquare size={13} className="text-blue-600" />
                        </Button>
                      </>
                    )}
                    {row.status === 'approved' && (
                      <Button size="sm" variant="ghost" onClick={() => setConfirmPost(row.id)} disabled={postingId === row.id} title={t('inventory.post')} className="h-7 w-7 p-0">
                        <BookOpen size={13} className="text-emerald-600" />
                      </Button>
                    )}
                    <Can action="delete" module="inventory">
                      <ActionButtons onView={undefined} onEdit={undefined} onDelete={() => setConfirmDelete(row.id)} showView={false} showEdit={false} showPrint={false} showExport={false} />
                    </Can>
                  </div>
                ),
              },
            ]}
            keyExtractor={(row) => row.id}
            isLoading={isLoading}
            emptyMessage=""
          />
        )}
      </Card>

      {/* ─── Create adjustment (professional multi-line document) ─── */}
      <Modal
        isOpen={isOpen}
        onClose={closeCreateModal}
        title={t('inventory.newAdjustment')}
        description={t('inventory.adjustment.createDesc')}
        size="4xl"
        footer={
          <div className="flex gap-2 ml-auto">
            <Button variant="secondary" onClick={closeCreateModal} disabled={saving}>{t('cancel')}</Button>
            <Button variant="primary" onClick={handleAdd} leftIcon={<Save size={16} />} isLoading={saving} disabled={saving || totals.lineCount === 0}>
              {t('save')}
            </Button>
          </div>
        }
      >
        <div className="space-y-5">
          {/* Document header */}
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 p-4">
            <div className="flex items-center gap-2 mb-3">
              <SlidersHorizontal size={16} className="text-primary-600" />
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">{t('inventory.adjustment.documentDetails')}</h3>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <Input
                label={t('inventory.date')}
                type="date"
                value={form.date || ''}
                onChange={(e) => setForm((prev) => ({ ...prev, date: e.target.value }))}
              />
              <Input
                label={t('inventory.adjustment.number')}
                value={form.adjustmentNumber || ''}
                onChange={(e) => setForm((prev) => ({ ...prev, adjustmentNumber: e.target.value }))}
              />
              <div className="sm:col-span-2">
                <label className="block text-xs font-semibold text-slate-500 mb-1.5 flex items-center gap-1.5">
                  <Warehouse size={13} /> {t('inventory.adjustment.headerWarehouse')} *
                </label>
                <WarehouseSelect
                  companyId={companyId}
                  value={form.warehouseId || ''}
                  onChange={handleWarehouseChange}
                />
                <p className="text-xs text-slate-500 mt-1">{t('inventory.adjustment.headerWarehouseHint')}</p>
              </div>
            </div>
          </div>

          {/* Lines */}
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-slate-50 dark:bg-slate-900/50 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <Package size={16} className="text-primary-600" />
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">{t('inventory.adjustment.lineDetails')}</h3>
                <span className="text-xs text-slate-500">({totals.lineCount})</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1 text-xs text-primary-700 dark:text-primary-300 bg-primary-50 dark:bg-primary-900/30 px-2 py-1 rounded-md border border-primary-200 dark:border-primary-800">
                  <Sparkles size={12} /> {t('inventory.adjustment.autoFilled')}
                </span>
                <Button size="sm" variant="secondary" leftIcon={<Plus size={13} />} onClick={addLine} type="button">
                  {t('inventory.adjustment.addLine')}
                </Button>
              </div>
            </div>

            <div className="p-3 space-y-3">
              {lines.map((l, idx) => {
                const lineWarehouse = effectiveWarehouseId(l, headerWarehouseId);
                const lineValue = Math.abs(num(l.difference)) * num(l.unitCost);
                const product = productsById.get(l.productId);
                return (
                  <div
                    key={l.id || `new-${idx}`}
                    className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 shadow-sm"
                  >
                    <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
                      {/* Product */}
                      <div className="lg:col-span-4">
                        <label className="block text-xs font-semibold text-slate-500 mb-1.5">{t('inventory.productName')} *</label>
                        <ProductSelect
                          companyId={companyId}
                          value={l.productId || ''}
                          onChange={(v) =>
                            updateLine(idx, { productId: typeof v === 'string' ? v : '' })
                          }
                          onProductChange={(p) => setLineProduct(idx, p)}
                          selectedLabel={l.productName}
                          selectedSublabel={l.productCode}
                          showBarcode
                          showStock
                          showPrice={false}
                          module="inventory"
                        />
                        {product ? (
                          <p className="text-xs text-slate-500 mt-1 truncate">
                            {product.code} • {product.unit}
                          </p>
                        ) : l.productCode ? (
                          <p className="text-xs text-slate-500 mt-1 truncate">{l.productCode}</p>
                        ) : null}
                      </div>

                      {/* System qty (read-only auto) */}
                      <div className="lg:col-span-2">
                        <Input
                          label={t('inventory.systemQty')}
                          type="number"
                          step="0.01"
                          value={l.systemQty ?? 0}
                          readOnly
                          helperText={t('inventory.adjustment.systemQtyReadOnly')}
                          className="[&_input]:bg-slate-50 dark:[&_input]:bg-slate-800/50 [&_input]:cursor-not-allowed"
                        />
                        <p className="hidden lg:block text-[10px] text-slate-400 mt-0.5">{t('inventory.adjustment.autoSystemQty')}</p>
                      </div>

                      {/* Actual qty (editable count) */}
                      <div className="lg:col-span-2">
                        <Input
                          label={t('inventory.adjustment.countedQty')}
                          type="number"
                          step="0.01"
                          min="0"
                          value={l.actualQty ?? 0}
                          onChange={(e) => updateLine(idx, { actualQty: num(e.target.value) })}
                          helperText={t('inventory.adjustment.actualQtyHint')}
                        />
                      </div>

                      {/* Unit cost (read-only auto) */}
                      <div className="lg:col-span-2">
                        <Input
                          label={t('inventory.costPrice')}
                          type="number"
                          step="0.01"
                          min="0"
                          value={l.unitCost ?? 0}
                          readOnly
                          helperText={t('inventory.adjustment.costReadOnly')}
                          className="[&_input]:bg-slate-50 dark:[&_input]:bg-slate-800/50 [&_input]:cursor-not-allowed"
                        />
                        <p className="hidden lg:block text-[10px] text-slate-400 mt-0.5">{t('inventory.adjustment.autoCost')}</p>
                      </div>

                      {/* Difference + value (read-only auto) */}
                      <div className="lg:col-span-2 flex flex-col gap-2">
                        <div className={`rounded-lg border px-3 py-2 text-sm font-bold tabular-nums ${l.difference > 0 ? 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 border-emerald-200' : l.difference < 0 ? 'bg-rose-50 dark:bg-rose-900/20 text-rose-700 border-rose-200' : 'bg-slate-50 dark:bg-slate-800 text-slate-600 border-slate-200'}`}>
                          <span className="text-[10px] font-semibold block text-slate-500">{t('inventory.difference')}</span>
                          {l.difference > 0 ? '+' : ''}{formatNumber(l.difference)}
                          <span className="block text-[10px] font-normal text-slate-500 mt-0.5">
                            {l.difference === 0 ? t('inventory.adjustment.noDifference') : l.difference > 0 ? t('inventory.adjustment.surplus') : t('inventory.adjustment.shortage')}
                          </span>
                        </div>
                        <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 px-3 py-2 text-xs text-slate-600 dark:text-slate-300">
                          <span className="text-[10px] font-semibold block text-slate-500">{t('inventory.adjustment.lineValue')}</span>
                          <span className="font-bold tabular-nums">{formatCurrency(lineValue)}</span>
                        </div>
                      </div>

                      {/* Remove */}
                      <div className="lg:col-span-1 flex justify-end lg:justify-center">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => removeLine(idx)}
                          type="button"
                          title={t('delete')}
                          className="h-9 w-9 p-0 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/20"
                          disabled={lines.length <= 1}
                        >
                          <Trash2 size={14} />
                        </Button>
                      </div>
                    </div>

                    {/* Per-line reason */}
                    <div className="mt-3">
                      <Input
                        label={t('inventory.reason')}
                        value={l.reason || ''}
                        onChange={(e) => updateLine(idx, { reason: e.target.value })}
                        placeholder={t('inventory.adjustment.reasonPlaceholder')}
                      />
                    </div>

                    {!l.productId && (
                      <p className="text-xs text-amber-600 mt-2">{t('inventory.adjustment.selectProductFirst')}</p>
                    )}
                    {stockLoading && l.productId && !lineWarehouse && (
                      <p className="text-xs text-slate-500 mt-2">{t('common.loading')}</p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Reason */}
          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1.5">{t('inventory.reason')}</label>
            <textarea
              value={form.reason || ''}
              onChange={(e) => setForm((prev) => ({ ...prev, reason: e.target.value }))}
              placeholder={t('inventory.adjustment.reasonPlaceholder')}
              rows={2}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 resize-none"
            />
          </div>

          {/* Totals summary */}
          <SummaryStrip
            totals={totals}
            formatNumber={formatNumber}
            formatCurrency={formatCurrency}
            t={t}
          />
        </div>
      </Modal>

      {/* ─── Edit adjustment (draft, multi-line) ─── */}
      <Modal
        isOpen={isEditOpen}
        onClose={closeEditModal}
        title={t('inventory.editAdjustment') || t('inventory.adjustment.editDesc')}
        description={t('inventory.adjustment.editDesc')}
        size="4xl"
        footer={
          <div className="flex gap-2 ml-auto">
            <Button variant="secondary" onClick={closeEditModal} disabled={saving}>{t('cancel')}</Button>
            <Button variant="primary" onClick={handleUpdate} leftIcon={<Save size={16} />} isLoading={saving} disabled={saving || totals.lineCount === 0}>
              {t('save')}
            </Button>
          </div>
        }
      >
        <div className="space-y-5">
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 p-4">
            <div className="flex items-center gap-2 mb-3">
              <SlidersHorizontal size={16} className="text-primary-600" />
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">{t('inventory.adjustment.documentDetails')}</h3>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <Input label={t('inventory.date')} type="date" value={form.date || ''} readOnly className="[&_input]:bg-slate-50 dark:[&_input]:bg-slate-800/50 [&_input]:cursor-not-allowed" />
              <Input label={t('inventory.adjustment.number')} value={form.adjustmentNumber || ''} readOnly className="[&_input]:bg-slate-50 dark:[&_input]:bg-slate-800/50 [&_input]:cursor-not-allowed" />
              <div className="sm:col-span-2">
                <label className="block text-xs font-semibold text-slate-500 mb-1.5 flex items-center gap-1.5">
                  <Warehouse size={13} /> {t('inventory.adjustment.headerWarehouse')} *
                </label>
                <WarehouseSelect companyId={companyId} value={form.warehouseId || ''} onChange={handleWarehouseChange} />
                <p className="text-xs text-slate-500 mt-1">{t('inventory.adjustment.headerWarehouseHint')}</p>
              </div>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-slate-50 dark:bg-slate-900/50 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <Package size={16} className="text-primary-600" />
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">{t('inventory.adjustment.lineDetails')}</h3>
                <span className="text-xs text-slate-500">({totals.lineCount})</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1 text-xs text-primary-700 dark:text-primary-300 bg-primary-50 dark:bg-primary-900/30 px-2 py-1 rounded-md border border-primary-200 dark:border-primary-800">
                  <Sparkles size={12} /> {t('inventory.adjustment.autoFilled')}
                </span>
                <Button size="sm" variant="secondary" leftIcon={<Plus size={13} />} onClick={addLine} type="button">
                  {t('inventory.adjustment.addLine')}
                </Button>
              </div>
            </div>

            <div className="p-3 space-y-3">
              {lines.map((l, idx) => {
                const lineValue = Math.abs(num(l.difference)) * num(l.unitCost);
                const product = productsById.get(l.productId);
                return (
                  <div key={l.id || `new-${idx}`} className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 shadow-sm">
                    <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
                      <div className="lg:col-span-4">
                        <label className="block text-xs font-semibold text-slate-500 mb-1.5">{t('inventory.productName')} *</label>
                        <ProductSelect
                          companyId={companyId}
                          value={l.productId || ''}
                          onChange={(v) => updateLine(idx, { productId: typeof v === 'string' ? v : '' })}
                          onProductChange={(p) => setLineProduct(idx, p)}
                          selectedLabel={l.productName}
                          selectedSublabel={l.productCode}
                          showBarcode
                          showStock
                          showPrice={false}
                          module="inventory"
                        />
                        {product ? <p className="text-xs text-slate-500 mt-1 truncate">{product.code} • {product.unit}</p> : null}
                      </div>

                      <div className="lg:col-span-2">
                        <Input label={t('inventory.systemQty')} type="number" step="0.01" value={l.systemQty ?? 0} readOnly helperText={t('inventory.adjustment.systemQtyReadOnly')} className="[&_input]:bg-slate-50 dark:[&_input]:bg-slate-800/50 [&_input]:cursor-not-allowed" />
                      </div>
                      <div className="lg:col-span-2">
                        <Input label={t('inventory.adjustment.countedQty')} type="number" step="0.01" min="0" value={l.actualQty ?? 0} onChange={(e) => updateLine(idx, { actualQty: num(e.target.value) })} />
                      </div>
                      <div className="lg:col-span-2">
                        <Input label={t('inventory.costPrice')} type="number" step="0.01" min="0" value={l.unitCost ?? 0} readOnly helperText={t('inventory.adjustment.costReadOnly')} className="[&_input]:bg-slate-50 dark:[&_input]:bg-slate-800/50 [&_input]:cursor-not-allowed" />
                      </div>

                      <div className="lg:col-span-2 flex flex-col gap-2">
                        <div className={`rounded-lg border px-3 py-2 text-sm font-bold tabular-nums ${l.difference > 0 ? 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 border-emerald-200' : l.difference < 0 ? 'bg-rose-50 dark:bg-rose-900/20 text-rose-700 border-rose-200' : 'bg-slate-50 dark:bg-slate-800 text-slate-600 border-slate-200'}`}>
                          <span className="text-[10px] font-semibold block text-slate-500">{t('inventory.difference')}</span>
                          {l.difference > 0 ? '+' : ''}{formatNumber(l.difference)}
                          <span className="block text-[10px] font-normal text-slate-500 mt-0.5">
                            {l.difference === 0 ? t('inventory.adjustment.noDifference') : l.difference > 0 ? t('inventory.adjustment.surplus') : t('inventory.adjustment.shortage')}
                          </span>
                        </div>
                        <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 px-3 py-2 text-xs text-slate-600 dark:text-slate-300">
                          <span className="text-[10px] font-semibold block text-slate-500">{t('inventory.adjustment.lineValue')}</span>
                          <span className="font-bold tabular-nums">{formatCurrency(lineValue)}</span>
                        </div>
                      </div>

                      <div className="lg:col-span-1 flex justify-end lg:justify-center">
                        <Button size="sm" variant="ghost" onClick={() => removeLine(idx)} type="button" title={t('delete')} className="h-9 w-9 p-0 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/20" disabled={lines.length <= 1}>
                          <Trash2 size={14} />
                        </Button>
                      </div>
                    </div>

                    <div className="mt-3">
                      <Input label={t('inventory.reason')} value={l.reason || ''} onChange={(e) => updateLine(idx, { reason: e.target.value })} placeholder={t('inventory.adjustment.reasonPlaceholder')} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1.5">{t('inventory.reason')}</label>
            <textarea value={form.reason || ''} onChange={(e) => setForm((prev) => ({ ...prev, reason: e.target.value }))} rows={2} className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500/20 resize-none" />
          </div>

          <SummaryStrip totals={totals} formatNumber={formatNumber} formatCurrency={formatCurrency} t={t} />
        </div>
      </Modal>

      <ConfirmDialog isOpen={!!confirmDelete} onClose={() => setConfirmDelete(null)} onConfirm={() => confirmDelete && handleDelete(confirmDelete)} title={t('delete')} message={t('inventory.deleteConfirm')} variant="danger" />
      <ConfirmDialog isOpen={!!confirmApprove} onClose={() => setConfirmApprove(null)} onConfirm={() => confirmApprove && handleApprove(confirmApprove)} title={t('inventory.approve')} message={t('inventory.approveConfirm')} variant="info" />
      <ConfirmDialog
        isOpen={!!confirmPost}
        onClose={() => setConfirmPost(null)}
        onConfirm={() => {
          const adj = adjustments.find((a) => a.id === confirmPost);
          if (adj) handlePost(adj);
        }}
        title={t('inventory.postAdjustment')}
        message={t('inventory.postAdjustmentConfirm')}
        variant="warning"
      />
    </div>
  );
};

function SummaryStrip({
  totals,
  formatNumber,
  formatCurrency,
  t,
}: {
  totals: ReturnType<typeof adjustmentTotals>;
  formatNumber: (value: number | string, decimals?: number) => string;
  formatCurrency: (value: number | string, currencyCode?: string) => string;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const cards = [
    { label: t('inventory.adjustment.items'), value: formatNumber(totals.lineCount, 0), icon: Package, tone: 'slate' },
    { label: t('inventory.adjustment.totalSystemQty'), value: formatNumber(totals.systemQty), icon: Layers, tone: 'slate' },
    { label: t('inventory.adjustment.totalActualQty'), value: formatNumber(totals.actualQty), icon: CheckSquare, tone: 'blue' },
    { label: t('inventory.adjustment.totalDifference'), value: `${totals.difference > 0 ? '+' : ''}${formatNumber(totals.difference)}`, icon: Calculator, tone: totals.difference > 0 ? 'emerald' : totals.difference < 0 ? 'rose' : 'slate' },
    { label: t('inventory.adjustment.surplusValue'), value: formatCurrency(totals.surplusValue), icon: TrendingUp, tone: 'emerald' },
    { label: t('inventory.adjustment.shortageValue'), value: formatCurrency(totals.shortageValue), icon: TrendingDown, tone: 'rose' },
    { label: t('inventory.adjustment.netVariance'), value: formatCurrency(totals.netVarianceValue), icon: Sparkles, tone: totals.netVarianceValue >= 0 ? 'emerald' : 'rose' },
  ] as const;

  const toneClass: Record<string, string> = {
    slate: 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200',
    blue: 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300',
    emerald: 'bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300',
    rose: 'bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300',
  };

  return (
    <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
      <div className="flex items-center justify-between gap-2 mb-3">
        <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
          <Calculator size={16} className="text-primary-600" /> {t('inventory.adjustment.summary')}
        </h3>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
        {cards.map((c) => {
          const Icon = c.icon;
          return (
            <div key={c.label} className={`rounded-xl border p-3 ${toneClass[c.tone] ?? toneClass.slate}`}>
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="text-[11px] font-semibold">{c.label}</span>
                <Icon size={13} className="opacity-70" />
              </div>
              <span className="text-base font-bold tabular-nums">{c.value}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default StockAdjustmentPage;

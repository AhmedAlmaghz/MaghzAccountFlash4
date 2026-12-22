import React, { useState, useMemo } from 'react';
import { Wrench, Plus, Trash2, ArrowRight, FileBarChart, Printer, Layers, ClipboardList, PlayCircle, CheckCircle2, Factory, XCircle, RotateCcw, UserCog } from 'lucide-react';
import { Card, Button, Input, Modal, Table } from '@/core/ui/components';
import { Pagination } from '@/core/ui/components/Pagination';
import { DeleteWithReasonDialog } from '@/core/ui/components/DeleteWithReasonDialog';
import { isSoftDeleted, softDeletedRowClassName, restoreSoftDeletedDocument } from '@/core/utils/softDelete';
import { useAuthStore } from '@/modules/auth/store';
import { StatusBadge } from '@/core/ui/components/StatusBadge';
import { ActionButtons } from '@/core/ui/components/ActionButtons';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { ProductSelect } from '@/core/ui/components/smart/fields/ProductSelect';
import { EmployeeSelect } from '@/core/ui/components/smart/fields/EmployeeSelect';
import { WarehouseSelect } from '@/core/ui/components/smart';
import { ProductUnitSelect } from '@/core/ui/components/smart';
import { toBaseQty } from '@/core/utils/unitConversion';
import { localToday } from '@/core/utils/date';
import { useToastStore } from '@/core/store/toastStore';
import { useAppStore } from '@/core/store';
import { useWorkOrdersPaginated, useWorkOrderVariance } from '../hooks/useManufacturing';
import { manufacturingApi } from '../api';
import { useFormatters } from '@/core/utils/useFormatters';
import { Can } from '@/core/ui/components/PermissionGate';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useDocumentSequence } from '@/core/utils/useDocumentSequence';
import { printHtmlDocument } from '@/core/reports/pdf/reportPdfExporter';
import type { WorkOrder, WorkOrderLine } from '../types';

interface WorkOrderFormLine {
  materialId: string;
  plannedQuantity: number;
  unitCost: number;
  /** Display unit (base values persisted, converted at save). */
  unitId?: string;
  unitFactor?: number;
  unitName?: string;
}

const STATUS_FLOW: WorkOrder['status'][] = ['planned', 'in_progress', 'completed', 'cancelled'];
void STATUS_FLOW;

export const WorkOrdersPage: React.FC = () => {
  const { t } = useTranslation();
  const activeCompany = useAppStore((state) => state.activeCompany);
  const companyId = activeCompany?.id || '';
  const [statusFilter, setStatusFilter] = useState('');
  const [showDeleted, setShowDeleted] = useState(false);
  const currentUser = useAuthStore((state) => state.user);
  const filters = useMemo(() => ({ status: statusFilter || undefined, includeDeleted: showDeleted }), [statusFilter, showDeleted]);
  const { items: workOrders, total, page, pageSize, isLoading, goToPage, changePageSize, create, update, remove, changeStatus, reload } = useWorkOrdersPaginated(companyId, filters);
  const { formatCurrency } = useFormatters(companyId);
  const { getNextNumber } = useDocumentSequence();

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  const [isVarianceOpen, setIsVarianceOpen] = useState(false);
  const [editing, setEditing] = useState<WorkOrder | null>(null);
  const [viewing, setViewing] = useState<{ workOrder: WorkOrder; lines: WorkOrderLine[] } | null>(null);
  const [selectedVarianceId, setSelectedVarianceId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<WorkOrder | null>(null);
  const [confirmStatus, setConfirmStatus] = useState<{ id: string; status: WorkOrder['status'] } | null>(null);
const [producedQty, setProducedQty] = useState('');
const [outputWarehouseId, setOutputWarehouseId] = useState('');
const [returnMaterials, setReturnMaterials] = useState(true);
const [isEditingActual, setIsEditingActual] = useState(false);
// Consumption lines of the order being COMPLETED — the user records the ACTUAL
// quantity per material; an empty field means "same as planned".
const [completionLines, setCompletionLines] = useState<{ id: string; materialName: string; plannedQuantity: number; actualQuantity: string; unitCost: number; actualUnitCost: number }[]>([]);

  const openStatusConfirm = async (id: string, status: WorkOrder['status']) => {
    setConfirmStatus({ id, status });
    setCompletionLines([]);
    if (status !== 'completed') return;
    // Phase 4: pre-select the default FG warehouse (user may still change it).
    if (companyId) {
      import('@/core/utils/stockPolicy').then(({ resolveDefaultWarehouse }) =>
        resolveDefaultWarehouse(companyId, 'fg').then((wh) => {
          if (wh) setOutputWarehouseId(wh);
        }).catch(() => {})
      );
    }
    // Ask the user for actual consumption: load the order's material lines.
    // ACTUAL = PLANNED by default (best practice): fields are PRE-FILLED with
    // the planned quantities/costs so completing a standard order is one
    // click; the user only edits the rows that deviated.
    const res = await manufacturingApi.getWorkOrderById(id, companyId);
    if (res.success && res.data) {
      const wo = res.data.workOrder;
      // Default produced qty = batches × BOM output (expected production).
      const outQty = Math.max(Number(wo.bomOutputQuantity) || 1, 1);
      setProducedQty(String(Math.round((Number(wo.quantity) || 0) * outQty * 10000) / 10000));
    }
    if (res.success && res.data?.lines?.length) {
      setCompletionLines(
        res.data.lines.map((l) => {
          const planned = Number(l.plannedQuantity) || 0;
          const hasActual = l.actualQuantity != null && Number(l.actualQuantity) > 0;
          const hasActualCost = l.actualUnitCost != null && Number(l.actualUnitCost) > 0;
          return {
            id: l.id,
            materialName: l.materialName || l.materialId.slice(0, 8),
            plannedQuantity: planned,
            actualQuantity: hasActual ? String(Number(l.actualQuantity)) : String(planned),
            unitCost: Number(l.unitCost) || 0,
            actualUnitCost: hasActualCost ? Number(l.actualUnitCost) : Number(l.unitCost) || 0,
          };
        })
      );
    }
  };

  const [formData, setFormData] = useState({ orderNumber: '', productId: '', bomId: '', quantity: '1', plannedStartDate: '', plannedEndDate: '', notes: '', batchNumber: '', supervisorId: '' });
  const [availableBoms, setAvailableBoms] = useState<{ id: string; version: string; totalCost?: number; outputQuantity?: number }[]>([]);
  // Per-batch material quantities of the selected BOM (base, before × batches).
  const [bomBaseLines, setBomBaseLines] = useState<WorkOrderFormLine[] | null>(null);
  const [bomOutputQuantity, setBomOutputQuantity] = useState<number>(1);
  const [lines, setLines] = useState<WorkOrderFormLine[]>([{ materialId: '', plannedQuantity: 1, unitCost: 0, unitId: undefined, unitFactor: 1, unitName: undefined }]);
  // Production costs (labor / energy / packaging / other) — capitalized on completion.
  const [productionCosts, setProductionCosts] = useState<{ category: 'labor' | 'energy' | 'packaging' | 'other'; description: string; amount: string }[]>([
    { category: 'labor', description: '', amount: '' },
    { category: 'energy', description: '', amount: '' },
    { category: 'packaging', description: '', amount: '' },
    { category: 'other', description: '', amount: '' },
  ]);

  // ── Live cost computation (server recomputes the same formula on save) ──
  const materialsTotal = useMemo(
    () => Math.round(lines.reduce((s, l) => s + ((Number(l.plannedQuantity) || 0) * (Number(l.unitCost) || 0)), 0) * 100) / 100,
    [lines]
  );

  const productionCostsTotal = useMemo(
    () => Math.round(productionCosts.reduce((s, c) => s + (Number(c.amount) || 0), 0) * 100) / 100,
    [productionCosts]
  );

  const grandTotal = useMemo(
    () => Math.round((materialsTotal + productionCostsTotal) * 100) / 100,
    [materialsTotal, productionCostsTotal]
  );

  const batches = Math.max(Number(formData.quantity) || 0, 0);
  const expectedProduction = useMemo(
    () => Math.round(batches * bomOutputQuantity * 10000) / 10000,
    [batches, bomOutputQuantity]
  );

  const today = useMemo(() => localToday(), []);

  const resetForm = () => {
    setFormData({ orderNumber: '', productId: '', bomId: '', quantity: '1', plannedStartDate: today, plannedEndDate: today, notes: '', batchNumber: '', supervisorId: '' });
    setAvailableBoms([]);
    setBomBaseLines(null);
    setBomOutputQuantity(1);
    setLines([{ materialId: '', plannedQuantity: 1, unitCost: 0, unitId: undefined, unitFactor: 1, unitName: undefined }]);
    setProductionCosts([
      { category: 'labor', description: '', amount: '' },
      { category: 'energy', description: '', amount: '' },
      { category: 'packaging', description: '', amount: '' },
      { category: 'other', description: '', amount: '' },
    ]);
    setEditing(null);
  };

  const openCreate = async () => {
    resetForm();
    const seq = await getNextNumber('work_order', companyId);
    // Auto-generate the lot number up front so the user sees it before saving.
    const bn = await manufacturingApi.getNextBatchNumber(companyId);
    setFormData((prev) => ({
      ...prev,
      orderNumber: seq?.number || 'WO-00001',
      batchNumber: bn?.success && bn.number ? bn.number : prev.batchNumber,
    }));
    setIsModalOpen(true);
  };

  const openEdit = async (wo: WorkOrder) => {
    setEditing(wo);
    setFormData({
      orderNumber: wo.orderNumber,
      productId: wo.productId,
      bomId: wo.bomId || '',
      quantity: String(wo.quantity),
      plannedStartDate: wo.plannedStartDate || today,
      plannedEndDate: wo.plannedEndDate || today,
      notes: wo.notes || '',
      batchNumber: wo.batchNumber || '',
      supervisorId: wo.supervisorId || '',
    });
    const res = await manufacturingApi.getWorkOrderById(wo.id, companyId);
    if (res.success && res.data) {
      // Stored values are base — display starts at factor 1.
      setLines(res.data.lines.map((l) => ({ materialId: l.materialId, plannedQuantity: l.plannedQuantity, unitCost: l.unitCost || 0, unitId: undefined, unitFactor: 1, unitName: undefined })));
      const pcs = res.data.workOrder.productionCosts || [];
      setProductionCosts([
        { category: 'labor', description: pcs.find((c) => c.category === 'labor')?.description || '', amount: pcs.find((c) => c.category === 'labor') ? String(pcs.find((c) => c.category === 'labor')!.amount) : '' },
        { category: 'energy', description: pcs.find((c) => c.category === 'energy')?.description || '', amount: pcs.find((c) => c.category === 'energy') ? String(pcs.find((c) => c.category === 'energy')!.amount) : '' },
        { category: 'packaging', description: pcs.find((c) => c.category === 'packaging')?.description || '', amount: pcs.find((c) => c.category === 'packaging') ? String(pcs.find((c) => c.category === 'packaging')!.amount) : '' },
        { category: 'other', description: pcs.find((c) => c.category === 'other')?.description || '', amount: pcs.find((c) => c.category === 'other') ? String(pcs.find((c) => c.category === 'other')!.amount) : '' },
      ]);
      const bomsRes = await manufacturingApi.getBoms(companyId);
      if (bomsRes.success && bomsRes.data) {
        setAvailableBoms(bomsRes.data.filter((b) => b.productId === wo.productId));
        if (wo.bomId) {
          const selected = bomsRes.data.find((b) => b.id === wo.bomId);
          setBomOutputQuantity(selected?.outputQuantity ?? 1);
        }
      }
    } else {
      setLines([]);
    }
    setIsModalOpen(true);
  };

  const openView = async (wo: WorkOrder) => {
    const res = await manufacturingApi.getWorkOrderById(wo.id, companyId);
    if (res.success && res.data) {
      setViewing(res.data);
      setIsDetailOpen(true);
    }
  };

  const openVariance = (id: string) => {
    setSelectedVarianceId(id);
    setIsVarianceOpen(true);
  };

  const handleSave = async () => {
    const addToast = useToastStore.getState().addToast;
    if (!formData.orderNumber || !formData.productId || !formData.quantity || Number(formData.quantity) <= 0) {
      addToast('error', t('manufacturing.workOrders.requiredFields'));
      return;
    }
    // Date validation (best practice): a schedule must make sense —
    // the planned end can never be before the planned start.
    if (formData.plannedStartDate && formData.plannedEndDate && formData.plannedEndDate < formData.plannedStartDate) {
      addToast('error', t('manufacturing.workOrders.invalidDates'));
      return;
    }
    const pcs = productionCosts
      .filter((c) => Number(c.amount) > 0)
      .map((c) => ({ category: c.category, description: c.description || undefined, amount: Number(c.amount) }));
    const payload = {
      companyId,
      orderNumber: formData.orderNumber,
      productId: formData.productId,
      bomId: formData.bomId || undefined,
      quantity: Number(formData.quantity) || 0,
      status: (editing ? editing.status : 'planned') as WorkOrder['status'],
      plannedStartDate: formData.plannedStartDate || undefined,
      plannedEndDate: formData.plannedEndDate || undefined,
      batchNumber: formData.batchNumber || undefined,
      supervisorId: formData.supervisorId || undefined,
      productionCosts: pcs,
      notes: formData.notes || undefined,
      // totalCost is computed SERVER-SIDE (materials + production costs) —
      // the same formula the live card shows. No client override.
      // Empty default rows (materialId = '') must be excluded — zod rejects ''
      // as a uuid and the whole save fails silently otherwise.
      // Display qty/cost are in the chosen unit — persist base values.
      lines: lines
        .filter((l) => l.materialId && Number(l.plannedQuantity) > 0)
        .map((l) => {
          const factor = l.unitFactor && l.unitFactor > 0 ? l.unitFactor : 1;
          return { materialId: l.materialId, plannedQuantity: toBaseQty(Number(l.plannedQuantity), factor), unitCost: (Number(l.unitCost) || 0) / factor };
        }),
    };
    const res = editing ? await update(editing.id, payload) : await create(payload);
    if (res && res.success) {
      addToast('success', t(editing ? 'manufacturing.workOrders.updated' : 'manufacturing.workOrders.created'));
      setIsModalOpen(false);
      resetForm();
    } else {
      addToast('error', res?.error || t('common.error'));
    }
  };

  const handleDelete = async (reason: string) => {
    if (!confirmDelete) return;
    const res = await remove(confirmDelete, reason);
    if (res.success) {
      useToastStore.getState().addToast('success', t('softDelete.deleted'));
      setConfirmDelete(null);
    } else {
      useToastStore.getState().addToast('error', res.error || t('common.error'));
    }
  };

  const handleRestoreConfirm = async (reason: string) => {
    if (!restoreTarget) return;
    const res = await restoreSoftDeletedDocument(companyId, 'work_order', restoreTarget.id, reason, { userId: currentUser?.id, username: currentUser?.username });
    if (res.success) {
      useToastStore.getState().addToast('success', t('softDelete.restored'));
      await reload();
    } else {
      useToastStore.getState().addToast('error', res.error || t('common.error'));
    }
    setRestoreTarget(null);
  };

  const handleStatusChange = async () => {
    if (!confirmStatus) return;
    const addToast = useToastStore.getState().addToast;
    // Persist user-entered ACTUAL consumption before completing. The fields
    // are PRE-FILLED with planned values (mandatory) — empty is rejected,
    // fallback is forbidden: the persisted actual IS the source of truth.
    if (confirmStatus.status === 'completed' && completionLines.length > 0) {
      const empty = completionLines.find((l) => l.actualQuantity.trim() === '' || String(l.actualUnitCost).trim() === '');
      if (empty) {
        addToast('error', t('manufacturing.workOrders.negativeValuesError'));
        return;
      }
      const bad = completionLines.find((l) => {
        const q = Number(l.actualQuantity);
        const c = Number(l.actualUnitCost);
        return !Number.isFinite(q) || q < 0 || !Number.isFinite(c) || c < 0;
      });
      if (bad) {
        addToast('error', t('manufacturing.workOrders.negativeValuesError'));
        return;
      }
      const consumptions = completionLines.map((l) => ({
        id: l.id,
        actualQuantity: Number(l.actualQuantity),
        actualUnitCost: Number(l.actualUnitCost),
        unitCost: l.unitCost,
      }));
      const upd = await manufacturingApi.batchUpdateConsumptions(consumptions, companyId);
      if (!upd.success) {
        addToast('error', upd.error || t('common.error'));
        return;
      }
    }
    if (confirmStatus.status === 'completed') {
      if (!producedQty || producedQty.trim() === '') {
        addToast('error', t('manufacturing.workOrders.negativeValuesError'));
        return;
      }
      const pq = Number(producedQty);
      if (!Number.isFinite(pq) || pq <= 0) {
        addToast('error', t('manufacturing.workOrders.negativeValuesError'));
        return;
      }
      if (!outputWarehouseId) {
        addToast('error', t('manufacturing.workOrders.negativeValuesError'));
        return;
      }
    }
    const res = await changeStatus(
      confirmStatus.id,
      confirmStatus.status,
      confirmStatus.status === 'completed' && producedQty ? Number(producedQty) : undefined,
      confirmStatus.status === 'completed' && outputWarehouseId ? outputWarehouseId : undefined,
      confirmStatus.status === 'cancelled' ? { returnMaterials } : undefined
    );
    if (res && res.success === false) {
      addToast('error', res.error || t('common.error'));
    } else if (confirmStatus.status === 'completed' && res?.data) {
      addToast(
        'success',
        `${t('manufacturing.workOrders.statusUpdated')} — ${t('manufacturing.workOrders.unitCost')}: ${formatCurrency(res.data.unitCost ?? 0)} | ${t('manufacturing.workOrders.totalCost')}: ${formatCurrency(res.data.totalCost ?? 0)}`
      );
    } else {
      addToast('success', t('manufacturing.workOrders.statusUpdated'));
    }
    setConfirmStatus(null);
    setProducedQty('');
    setOutputWarehouseId('');
    setReturnMaterials(true);
    setCompletionLines([]);
  };

  // ── Status machine ────────────────────────────────────────────────────
  // Production flow: planned → in_progress → completed.
  // Cancellation is a SEPARATE action available from planned / in_progress.
  // A cancelled order can be reopened back to planned.
  const canAdvance = (status: WorkOrder['status']) => status === 'planned' || status === 'in_progress';

  const nextStatus = (status: WorkOrder['status']): WorkOrder['status'] | undefined =>
    status === 'planned' ? 'in_progress' : status === 'in_progress' ? 'completed' : undefined;

  const canCancel = (status: WorkOrder['status']) => status === 'planned' || status === 'in_progress';

  const statusActionLabel: Record<string, string> = {
    planned: t('manufacturing.status.startExecution'),
    in_progress: t('manufacturing.status.complete'),
    completed: '',
    cancelled: '',
  };

  const columns = [
    {
      key: 'orderNumber',
      header: t('manufacturing.table.orderNumber'),
      width: '135px',
      render: (row: WorkOrder) => (
        <span className="font-mono text-xs font-semibold bg-slate-50 dark:bg-slate-800 px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 flex items-center gap-1 w-fit">
          <Wrench size={12} className="text-teal-500" />
          {row.orderNumber}
        </span>
      ),
    },
    {
      key: 'productName',
      header: t('manufacturing.table.product'),
      render: (row: WorkOrder) => (
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-teal-500 to-teal-600 flex items-center justify-center text-white shrink-0">
            <Layers size={14} />
          </div>
          <span className="font-medium truncate">{row.productName || row.productId.slice(0, 8)}</span>
        </div>
      ),
    },
    { key: 'quantity', header: t('manufacturing.table.batches'), width: '90px', render: (row: WorkOrder) => <span className="tabular-nums font-medium">{row.quantity}</span> },
    { key: 'batchNumber', header: t('manufacturing.table.batchNumber'), width: '130px', render: (row: WorkOrder) => row.batchNumber ? <span className="font-mono text-xs bg-cyan-50 dark:bg-cyan-900/20 text-cyan-700 dark:text-cyan-300 px-2 py-1 rounded border border-cyan-200 dark:border-cyan-800">{row.batchNumber}</span> : '—' },
    { key: 'supervisorName', header: t('manufacturing.table.supervisor'), width: '130px', render: (row: WorkOrder) => row.supervisorName ? <span className="text-sm text-slate-600 dark:text-slate-300">{row.supervisorName}</span> : '—' },
    {
      key: 'dates',
      header: t('manufacturing.table.dates'),
      width: '160px',
      render: (row: WorkOrder) => {
        const planned = row.plannedStartDate || row.plannedEndDate
          ? `${row.plannedStartDate || '—'} → ${row.plannedEndDate || '—'}`
          : null;
        const actual = row.actualStartDate || row.actualEndDate
          ? `${row.actualStartDate || '—'} → ${row.actualEndDate || '—'}`
          : null;
        return (
          <div className="text-[11px] leading-tight space-y-0.5">
            {planned && <div className="text-slate-500 dark:text-slate-400 tabular-nums" title={t('manufacturing.workOrders.plannedDatesTitle')}>{planned}</div>}
            {actual && <div className="text-teal-600 dark:text-teal-400 font-medium tabular-nums" title={t('manufacturing.workOrders.actualDatesTitle')}>{actual}</div>}
            {!planned && !actual && <span className="text-slate-300">—</span>}
          </div>
        );
      },
    },
    { key: 'totalCost', header: t('manufacturing.table.cost'), align: 'right' as const, render: (row: WorkOrder) => row.totalCost !== undefined ? <span className="font-bold tabular-nums">{formatCurrency(row.totalCost)}</span> : '—' },
    { key: 'status', header: t('manufacturing.table.status'), width: '120px', render: (row: WorkOrder) => <StatusBadge status={row.status} /> },
    { key: 'actions', header: '', width: '210px', render: (row: WorkOrder) => (
      <div className="flex items-center gap-1">
        <ActionButtons onView={() => openView(row)} onEdit={isSoftDeleted(row) ? undefined : () => openEdit(row)} onDelete={!isSoftDeleted(row) && (row.status === 'planned' || row.status === 'cancelled') ? () => setConfirmDelete(row.id) : undefined} showPrint={false} />
        {isSoftDeleted(row) && (
          <Can action="delete" module="manufacturing">
            <Button variant="ghost" size="sm" title={t('softDelete.restore')} aria-label={t('softDelete.restore')} onClick={() => setRestoreTarget(row)} className="text-blue-600 hover:text-blue-700 hover:bg-blue-50">
              <RotateCcw size={14} />
            </Button>
          </Can>
        )}
        {canAdvance(row.status) && !isSoftDeleted(row) && (
          <Can action="edit" module="manufacturing">
            <Button variant="ghost" size="sm" title={statusActionLabel[row.status]} onClick={() => void openStatusConfirm(row.id, nextStatus(row.status)!)} className="text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50">
              <ArrowRight size={14} />
            </Button>
          </Can>
        )}
        {canCancel(row.status) && !isSoftDeleted(row) && (
          <Can action="edit" module="manufacturing">
            <Button variant="ghost" size="sm" title={t('manufacturing.status.cancel')} onClick={() => void openStatusConfirm(row.id, 'cancelled')} className="text-rose-600 hover:text-rose-700 hover:bg-rose-50">
              <XCircle size={14} />
            </Button>
          </Can>
        )}
        {row.status === 'cancelled' && !isSoftDeleted(row) && (
          <Can action="edit" module="manufacturing">
            <Button variant="ghost" size="sm" title={t('manufacturing.status.reopen')} onClick={() => void openStatusConfirm(row.id, 'planned')} className="text-blue-600 hover:text-blue-700 hover:bg-blue-50">
              <RotateCcw size={14} />
            </Button>
          </Can>
        )}
        {row.status === 'completed' && !isSoftDeleted(row) && (
          <Button variant="ghost" size="sm" title={t('manufacturing.actions.varianceReport')} onClick={() => openVariance(row.id)} className="text-blue-600 hover:text-blue-700 hover:bg-blue-50">
            <FileBarChart size={14} />
          </Button>
        )}
      </div>
    )},
  ];

  const kpis = useMemo(() => ({
    planned: workOrders.filter((w) => w.status === 'planned' && !isSoftDeleted(w)).length,
    inProgress: workOrders.filter((w) => w.status === 'in_progress' && !isSoftDeleted(w)).length,
    completed: workOrders.filter((w) => w.status === 'completed' && !isSoftDeleted(w)).length,
  }), [workOrders]);

  return (
    <div className="space-y-5 animate-fade-in">
      {/* Gradient Header */}
      <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-teal-700 via-teal-600 to-emerald-600 shadow-xl shadow-teal-900/10 dark:shadow-teal-900/20">
        <div className="absolute top-0 right-0 w-48 h-48 opacity-15 bg-white rounded-full -translate-y-1/3 translate-x-1/4" />
        <div className="absolute bottom-0 left-0 w-24 h-24 opacity-10 bg-white rounded-full translate-y-1/3 -translate-x-1/4" />
        <div className="relative px-6 py-10 sm:px-8 sm:py-12 text-white">
          <div className="flex items-center gap-3 mb-3">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium tracking-wide text-teal-100 bg-white/10 px-2.5 py-1 rounded-full backdrop-blur-sm border border-white/10">
              <Layers size={12} /> {t('manufacturing.workOrders.title')}
            </span>
          </div>
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-3xl font-extrabold tracking-tight mb-2">{t('manufacturing.workOrders.title')}</h2>
              <p className="text-teal-100/80 text-base max-w-lg">{t('manufacturing.workOrders.subtitle')}</p>
            </div>
            <Can action="create" module="manufacturing">
              <Button variant="secondary" leftIcon={<Plus size={16} />} onClick={openCreate} className="bg-white/10 hover:bg-white/20 text-white border-white/20 shrink-0">{t('manufacturing.workOrders.newWorkOrder')}</Button>
            </Can>
          </div>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: t('manufacturing.workOrders.totalCount'), value: String(total), icon: ClipboardList, color: 'from-teal-600 to-teal-700', bg: 'bg-gradient-to-br from-teal-50 to-teal-100 dark:from-teal-900/10 dark:to-teal-800/5' },
          { label: t('manufacturing.status.planned'), value: String(kpis.planned), icon: PlayCircle, color: 'from-blue-600 to-blue-700', bg: 'bg-gradient-to-br from-blue-50 to-blue-100 dark:from-blue-900/10 dark:to-blue-800/5' },
          { label: t('manufacturing.status.inProgress'), value: String(kpis.inProgress), icon: Wrench, color: 'from-amber-600 to-amber-700', bg: 'bg-gradient-to-br from-amber-50 to-amber-100 dark:from-amber-900/10 dark:to-amber-800/5' },
          { label: t('manufacturing.status.completed'), value: String(kpis.completed), icon: CheckCircle2, color: 'from-emerald-600 to-emerald-700', bg: 'bg-gradient-to-br from-emerald-50 to-emerald-100 dark:from-emerald-900/10 dark:to-emerald-800/5' },
        ].map((k) => (
          <Card key={k.label} className="p-0 overflow-hidden relative">
            <div className={`absolute top-0 left-0 w-full h-1 bg-gradient-to-r ${k.color}`} />
            <div className={`p-4 ${k.bg}`}>
              <div className="flex items-center justify-between">
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 leading-tight truncate">{k.label}</p>
                  <p className="text-xl md:text-2xl font-extrabold tabular-nums leading-tight mt-1 truncate">{k.value}</p>
                </div>
                <div className="p-2 rounded-lg bg-white dark:bg-slate-800 shadow-sm border border-slate-100 dark:border-slate-700 shrink-0">
                  <k.icon size={18} className="text-slate-600 dark:text-slate-300" />
                </div>
              </div>
            </div>
          </Card>
        ))}
      </div>

      {/* Toolbar */}
      <Card noPadding className="p-4 sm:p-5 border-t-2 border-teal-500/30">
        <span className="text-xs text-slate-500 font-medium">{t('manufacturing.workOrders.filterByStatus')}:</span>
        <div className="mt-2 flex items-center gap-2 flex-wrap">
          {[
            { v: '', l: t('settings.common.all') },
            { v: 'planned', l: t('manufacturing.status.planned') },
            { v: 'in_progress', l: t('manufacturing.status.inProgress') },
            { v: 'completed', l: t('manufacturing.status.completed') },
            { v: 'cancelled', l: t('manufacturing.status.cancelled') },
          ].map((o) => (
            <button
              key={o.v || 'all'}
              onClick={() => setStatusFilter(o.v)}
              className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-colors ${statusFilter === o.v ? 'bg-teal-600 text-white border-teal-600 shadow-sm' : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-teal-300'}`}
            >{o.l}</button>
          ))}
          <Can action="delete" module="manufacturing">
            <label className="flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer ms-2">
              <input type="checkbox" checked={showDeleted} onChange={(e) => setShowDeleted(e.target.checked)} className="h-4 w-4 rounded border-slate-300 accent-rose-600" />
              {t('softDelete.showDeleted')}
            </label>
          </Can>
        </div>
      </Card>

      <Card noPadding>
        {isLoading ? (
          <div className="space-y-3 p-4">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="h-14 bg-slate-100 dark:bg-slate-800 rounded-xl animate-pulse" />
            ))}
          </div>
        ) : workOrders.length === 0 && !statusFilter ? (
          <div className="py-8">
            <EmptyState icon="file" title={t('manufacturing.workOrders.emptyTitle')} description={t('manufacturing.workOrders.emptyDescription')} action={
              <Can action="create" module="manufacturing">
                <Button variant="primary" leftIcon={<Plus size={16} />} onClick={openCreate}>{t('manufacturing.workOrders.newWorkOrder')}</Button>
              </Can>
            } />
          </div>
        ) : workOrders.length === 0 ? (
          <div className="py-10">
            <EmptyState icon="search" title={t('sales.filter.noResults')} description={t('sales.filter.noResultsDesc')} action={
              <Button variant="secondary" onClick={() => setStatusFilter('')}>{t('sales.filter.clearFilters')}</Button>
            } />
          </div>
        ) : (
          <>
            <Table<WorkOrder>
              data={workOrders}
              columns={columns}
              keyExtractor={(row) => row.id}
              emptyMessage={t('manufacturing.workOrders.emptyTitle')}
              rowClassName={(row) => softDeletedRowClassName(row)}
            />
            <div className="border-t border-slate-200 dark:border-slate-800">
              <Pagination page={page} pageSize={pageSize} total={total} onPageChange={goToPage} onPageSizeChange={changePageSize} />
            </div>
          </>
        )}
      </Card>

      {/* Create/Edit Modal */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => { setIsModalOpen(false); resetForm(); }}
        title={editing ? t('manufacturing.workOrders.editWorkOrder') : t('manufacturing.workOrders.newWorkOrder')}
        size="3xl"
        footer={
          <div className="flex items-center gap-2 justify-end w-full">
            <Button variant="secondary" onClick={() => { setIsModalOpen(false); resetForm(); }}>{t('settings.common.cancel')}</Button>
            <Button variant="primary" onClick={handleSave}>{t('settings.common.save')}</Button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <Input label={t('manufacturing.workOrders.orderNumber')} value={formData.orderNumber} onChange={(e) => setFormData((prev) => ({ ...prev, orderNumber: e.target.value }))} />
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1">{t('manufacturing.form.product')}</label>
              <ProductSelect companyId={companyId} manufacturingRole="finished" value={formData.productId} onChange={async (v) => {
                const productId = typeof v === 'string' ? v : '';
                setFormData((prev) => ({ ...prev, productId, bomId: '' }));
                if (productId) {
                  const res = await manufacturingApi.getBoms(companyId);
                  if (res.success && res.data) setAvailableBoms(res.data.filter((b) => b.productId === productId));
                  else setAvailableBoms([]);
                } else {
                  setAvailableBoms([]);
                }
              }} placeholder={t('manufacturing.form.selectProduct')} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1">{t('manufacturing.form.bom')}</label>
              <select value={formData.bomId} onChange={async (e) => {
                const bomId = e.target.value;
                setFormData((prev) => ({ ...prev, bomId }));
                if (bomId) {
                  const res = await manufacturingApi.getBomById(bomId, companyId);
                  if (res.success && res.data) {
                    const { bom, lines } = res.data;
                    const outQty = Math.max(Number(bom.outputQuantity) || 1, 0.0001);
                    setBomOutputQuantity(outQty);
                    const base = lines.map((l) => ({ materialId: l.materialId, plannedQuantity: Number(l.quantity), unitCost: Number(l.unitCost || 0), unitId: undefined, unitFactor: 1, unitName: undefined }));
                    setBomBaseLines(base);
                    const n = Math.max(Number(formData.quantity) || 1, 1);
                    setLines(base.map((l) => ({ ...l, plannedQuantity: Math.round(l.plannedQuantity * n * 10000) / 10000 })));
                  }
                } else {
                  setBomBaseLines(null);
                  setBomOutputQuantity(1);
                  setLines([{ materialId: '', plannedQuantity: 1, unitCost: 0, unitId: undefined, unitFactor: 1, unitName: undefined }]);
                }
              }} disabled={availableBoms.length === 0} className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 py-2 text-sm">
                <option value="">{availableBoms.length === 0 ? t('manufacturing.workOrders.noBom') : t('manufacturing.workOrders.withoutBom')}</option>
                {availableBoms.map((b) => (
                  <option key={b.id} value={b.id}>{t('manufacturing.form.version')} {b.version} ({b.outputQuantity ?? 1} {t('manufacturing.bom.unit')})</option>
                ))}
              </select>
            </div>
            <Input
              label={t('manufacturing.table.batches')}
              type="number"
              min={1}
              value={formData.quantity}
              onChange={(e) => {
                const val = e.target.value;
                setFormData((prev) => ({ ...prev, quantity: val }));
                const n = Math.max(Number(val) || 1, 1);
                if (bomBaseLines) {
                  setLines(bomBaseLines.map((l) => ({ ...l, plannedQuantity: Math.round(l.plannedQuantity * n * 10000) / 10000 })));
                }
              }}
              helperText={t('manufacturing.workOrders.batchesHint')}
            />
          </div>
          {formData.bomId && (
            <div className="rounded-lg bg-teal-50 dark:bg-teal-900/20 border border-teal-200 dark:border-teal-800 px-3 py-2 text-sm text-teal-800 dark:text-teal-300 flex items-center gap-2">
              <Factory size={14} />
              {t('manufacturing.workOrders.expectedProduction')}: <span className="font-bold tabular-nums">{expectedProduction}</span>
            </div>
          )}
          <div className="grid grid-cols-2 gap-4">
            <Input label={t('manufacturing.workOrders.plannedStartDate')} type="date" value={formData.plannedStartDate} onChange={(e) => setFormData((prev) => ({ ...prev, plannedStartDate: e.target.value }))} />
            <Input label={t('manufacturing.workOrders.plannedEndDate')} type="date" min={formData.plannedStartDate || undefined} value={formData.plannedEndDate} onChange={(e) => setFormData((prev) => ({ ...prev, plannedEndDate: e.target.value }))} />
          </div>
          {formData.plannedStartDate && formData.plannedEndDate && formData.plannedEndDate < formData.plannedStartDate && (
            <p className="text-xs text-rose-600 font-medium">{t('manufacturing.workOrders.invalidDates')}</p>
          )}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1 flex items-center gap-1"><UserCog size={13} /> {t('manufacturing.workOrders.supervisor')}</label>
              <EmployeeSelect companyId={companyId} value={formData.supervisorId || undefined} onChange={(v) => setFormData((prev) => ({ ...prev, supervisorId: typeof v === 'string' ? v : '' }))} placeholder={t('manufacturing.workOrders.selectSupervisor')} />
            </div>
            <Input
              label={t('manufacturing.table.batchNumber')}
              value={formData.batchNumber}
              onChange={(e) => setFormData((prev) => ({ ...prev, batchNumber: e.target.value }))}
              placeholder={t('manufacturing.workOrders.batchAutoHint')}
              helperText={t('manufacturing.workOrders.batchFormatHint')}
            />
          </div>

          <div className="border border-slate-200 dark:border-slate-700 rounded-lg p-4">
            <h4 className="text-sm font-semibold text-slate-700 dark:text-slate-200 mb-1">{t('manufacturing.workOrders.productionCosts')}</h4>
            <p className="text-xs text-slate-500 mb-3">{t('manufacturing.workOrders.productionCostsHint')}</p>
            <div className="space-y-2">
              {productionCosts.map((pc, idx) => (
                <div key={pc.category} className="grid grid-cols-12 gap-2 items-end">
                  <div className="col-span-3">
                    <span className="block text-sm font-medium text-slate-600 dark:text-slate-300 pb-2">
                      {pc.category === 'labor' ? t('manufacturing.costs.labor') : pc.category === 'energy' ? t('manufacturing.costs.energy') : pc.category === 'packaging' ? t('manufacturing.costs.packaging') : t('manufacturing.costs.other')}
                    </span>
                  </div>
                  <div className="col-span-6">
                    <Input
                      label={idx === 0 ? t('manufacturing.costs.description') : ''}
                      value={pc.description}
                      onChange={(e) => setProductionCosts((prev) => prev.map((c, i) => i === idx ? { ...c, description: e.target.value } : c))}
                      placeholder={t('manufacturing.costs.descriptionPlaceholder')}
                    />
                  </div>
                  <div className="col-span-3">
                    <Input
                      label={idx === 0 ? t('manufacturing.costs.amount') : ''}
                      type="number"
                      min={0}
                      value={pc.amount}
                      onChange={(e) => setProductionCosts((prev) => prev.map((c, i) => i === idx ? { ...c, amount: e.target.value } : c))}
                    />
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-3 pt-3 border-t border-slate-200 dark:border-slate-700 flex justify-between">
              <span className="font-semibold text-slate-700 dark:text-slate-200">{t('manufacturing.costs.total')}:</span>
              <span className="font-bold text-amber-600 tabular-nums">{formatCurrency(productionCostsTotal)}</span>
            </div>
          </div>

          <Input label={t('manufacturing.form.notes')} value={formData.notes} onChange={(e) => setFormData((prev) => ({ ...prev, notes: e.target.value }))} placeholder={t('manufacturing.form.notesPlaceholder')} />

          <div className="border border-slate-200 dark:border-slate-700 rounded-lg p-4">
            <h4 className="text-sm font-semibold text-slate-700 dark:text-slate-200 mb-3">{t('manufacturing.workOrders.plannedMaterials')}</h4>
            <div className="space-y-2">
              {lines.map((line, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2 items-end">
                  <div className="col-span-4">
                    <ProductSelect
                      companyId={companyId}
                      manufacturingRole="material"
                      value={line.materialId}
                      onChange={(v) => setLines((prev) => prev.map((l, i) => (i === idx ? { ...l, materialId: typeof v === 'string' ? v : '', unitId: undefined, unitFactor: 1, unitName: undefined } : l)))}
                      onProductChange={(product) =>
                        setLines((prev) =>
                          prev.map((l, i) =>
                            i === idx ? { ...l, materialId: product.id, unitCost: l.unitCost ? l.unitCost : Number(product.costPrice) || 0, unitId: undefined, unitFactor: 1, unitName: undefined } : l
                          )
                        )
                      }
                      showBarcode
                      showStock
                      placeholder={idx === 0 ? t('manufacturing.bom.selectMaterial') : ''}
                    />
                  </div>
                  <div className="col-span-2">
                    <ProductUnitSelect
                      companyId={companyId}
                      productId={line.materialId}
                      value={line.unitId}
                      onChange={(u) =>
                        setLines((prev) => prev.map((l, i) => {
                          if (i !== idx) return l;
                          const oldFactor = l.unitFactor && l.unitFactor > 0 ? l.unitFactor : 1;
                          const newFactor = u?.factor && u.factor > 0 ? u.factor : 1;
                          const baseCost = (Number(l.unitCost) || 0) / oldFactor;
                          return { ...l, unitId: u?.id, unitFactor: newFactor, unitName: u?.unitName, unitCost: baseCost * newFactor };
                        }))
                      }
                      mode="purchase"
                      size="sm"
                    />
                    {(line.unitFactor ?? 1) > 1 && (
                      <p className="text-[10px] text-slate-400 mt-0.5 tabular-nums">≈ {toBaseQty(line.plannedQuantity, line.unitFactor ?? 1)} {t('manufacturing.line.baseEquivalent')}</p>
                    )}
                  </div>
                  <div className="col-span-2">
                    <Input label={idx === 0 ? t('manufacturing.bom.quantity') : ''} type="number" value={String(line.plannedQuantity)} onChange={(e) => setLines((prev) => prev.map((l, i) => i === idx ? { ...l, plannedQuantity: Number(e.target.value) } : l))} />
                  </div>
                  <div className="col-span-3">
                    <Input label={idx === 0 ? t('manufacturing.bom.unitCost') : ''} type="number" value={String(line.unitCost)} onChange={(e) => setLines((prev) => prev.map((l, i) => i === idx ? { ...l, unitCost: Number(e.target.value) } : l))} />
                  </div>
                  {lines.length > 1 && (
                    <div className="col-span-1">
                      <Button variant="ghost" size="sm" onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))} className="text-rose-600">
                        <Trash2 size={16} />
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
            <Button variant="secondary" className="mt-3" onClick={() => setLines((prev) => [...prev, { materialId: '', plannedQuantity: 1, unitCost: 0 }])}>+ {t('manufacturing.actions.addMaterial')}</Button>
          </div>

          {/* Live auto-total card (server recomputes the same formula on save) */}
          <div className="rounded-xl border border-teal-200 dark:border-teal-800 bg-gradient-to-br from-teal-50 to-emerald-50 dark:from-teal-900/20 dark:to-emerald-900/20 p-4 space-y-2">
            <div className="flex items-center justify-between text-sm">
              <span className="text-slate-600 dark:text-slate-300">{t('manufacturing.workOrders.materialsCost')}</span>
              <span className="font-semibold tabular-nums">{formatCurrency(materialsTotal)}</span>
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-slate-600 dark:text-slate-300">{t('manufacturing.workOrders.productionCostsTotal')}</span>
              <span className="font-semibold tabular-nums">{formatCurrency(productionCostsTotal)}</span>
            </div>
            <div className="border-t border-teal-200 dark:border-teal-800 pt-2 flex items-center justify-between">
              <span className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5"><Factory size={15} className="text-teal-600" /> {t('manufacturing.workOrders.autoTotalCost')}</span>
              <span className="text-lg font-extrabold tabular-nums text-teal-700 dark:text-teal-300">{formatCurrency(grandTotal)}</span>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('manufacturing.workOrders.autoTotalHint')}</p>
          </div>
        </div>
      </Modal>

      {/* Detail Modal */}
      <Modal
        isOpen={isDetailOpen}
        onClose={() => { setIsDetailOpen(false); setViewing(null); setIsEditingActual(false); }}
        title={t('manufacturing.workOrders.details')}
        size="lg"
        footer={
          <div className="flex items-center gap-2 justify-end w-full">
            {(viewing?.workOrder.status === 'in_progress' || viewing?.workOrder.status === 'completed') && (
              <Can action="edit" module="manufacturing">
                <Button variant={isEditingActual ? 'primary' : 'secondary'} onClick={async () => {
                  if (isEditingActual && viewing) {
                    const consumptions = viewing.lines.map(line => ({
                      id: line.id,
                      actualQuantity: Number((document.getElementById(`actual-qty-${line.id}`) as HTMLInputElement)?.value) || 0,
                      actualUnitCost: Number((document.getElementById(`actual-cost-${line.id}`) as HTMLInputElement)?.value) || line.unitCost,
                      unitCost: line.unitCost,
                    }));
                    await manufacturingApi.batchUpdateConsumptions(consumptions, companyId);
                    const res = await manufacturingApi.getWorkOrderById(viewing.workOrder.id, companyId);
                    if (res.success && res.data) setViewing(res.data);
                    setIsEditingActual(false);
                  } else {
                    setIsEditingActual(true);
                  }
                }}>
                  {isEditingActual ? t('manufacturing.workOrders.saveActual') : t('manufacturing.workOrders.recordActual')}
                </Button>
              </Can>
            )}
            <Button variant="secondary" leftIcon={<Printer size={16} />} onClick={() => {
              if (!viewing) return;
              const rows = viewing.lines.map((l, i) => `<tr><td style="padding:8px;border:1px solid #e2e8f0;text-align:center">${i + 1}</td><td style="padding:8px;border:1px solid #e2e8f0">${l.materialName || l.materialId}</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:center">${l.plannedQuantity}</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:center">${l.actualQuantity ?? '—'}</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:center">${formatCurrency(l.unitCost)}</td></tr>`).join('');
              const html = `<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="UTF-8"><title>${t('manufacturing.workOrders.title')} ${viewing.workOrder.orderNumber}</title><!-- local fonts only; no external Google Fonts --><style>body{font-family:'Cairo',sans-serif;background:#f8fafc;padding:24px}.page{max-width:210mm;margin:0 auto;background:white;padding:32px;box-shadow:0 4px 6px rgba(0,0,0,0.1);border-radius:8px}h2{color:#1e40af;border-bottom:2px solid #1e40af;padding-bottom:8px}table{width:100%;border-collapse:collapse;font-size:13px;margin-top:16px}th{background:#1e40af;color:white;padding:10px;border:1px solid #1e40af}@media print{body{background:white;padding:0}.page{box-shadow:none;border-radius:0}}</style></head><body><div class="page"><h2>${t('manufacturing.workOrders.title')} #${viewing.workOrder.orderNumber}</h2><p><strong>${t('manufacturing.form.product')}:</strong> ${viewing.workOrder.productName || viewing.workOrder.productId}</p><p><strong>${t('manufacturing.table.status')}:</strong> ${viewing.workOrder.status}</p><p><strong>${t('manufacturing.workOrders.plannedQuantity')}:</strong> ${viewing.workOrder.quantity}</p><table><thead><tr><th>#</th><th>${t('manufacturing.bom.materialName')}</th><th>${t('manufacturing.status.planned')}</th><th>${t('manufacturing.status.actual')}</th><th>${t('manufacturing.bom.unitCost')}</th></tr></thead><tbody>${rows}</tbody></table><div style="margin-top:32px;text-align:center;font-size:12px;color:#94a3b8">${t('common.printFooter')}</div></div></body></html>`;
              printHtmlDocument(html, `work-order-${viewing.workOrder.orderNumber}.pdf`);
            }}>{t('settings.common.print')}</Button>
            <Button variant="secondary" onClick={() => { setIsDetailOpen(false); setViewing(null); setIsEditingActual(false); }}>{t('settings.common.close')}</Button>
          </div>
        }
      >
        {viewing && (
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-4 text-sm">
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-3"><span className="text-slate-500">{t('manufacturing.workOrders.orderNumber')}:</span><p className="font-semibold">{viewing.workOrder.orderNumber}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-3"><span className="text-slate-500">{t('manufacturing.form.product')}:</span><p className="font-semibold">{viewing.workOrder.productName || viewing.workOrder.productId}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-3"><span className="text-slate-500">{t('manufacturing.table.status')}:</span><p className="font-semibold"><StatusBadge status={viewing.workOrder.status} /></p></div>
            </div>
            {(viewing.workOrder.plannedStartDate || viewing.workOrder.plannedEndDate || viewing.workOrder.actualStartDate || viewing.workOrder.actualEndDate) && (
              <div className="grid grid-cols-2 gap-4 text-sm">
                <div className="bg-slate-50 dark:bg-slate-800 rounded p-3">
                  <span className="text-xs text-slate-500 block mb-0.5">{t('manufacturing.workOrders.plannedDatesTitle')}</span>
                  <p className="font-semibold tabular-nums">{viewing.workOrder.plannedStartDate || '—'} → {viewing.workOrder.plannedEndDate || '—'}</p>
                </div>
                <div className="bg-teal-50 dark:bg-teal-900/20 rounded p-3">
                  <span className="text-xs text-slate-500 block mb-0.5">{t('manufacturing.workOrders.actualDatesTitle')}</span>
                  <p className="font-semibold tabular-nums text-teal-700 dark:text-teal-300">{viewing.workOrder.actualStartDate || '—'} → {viewing.workOrder.actualEndDate || '—'}</p>
                </div>
              </div>
            )}
            {viewing.workOrder.status === 'completed' && Number(viewing.workOrder.totalCost) > 0 && (
              <div className="grid grid-cols-3 gap-4 text-sm">
                <div className="bg-blue-50 dark:bg-blue-900/20 rounded p-3"><span className="text-slate-500">{t('manufacturing.workOrders.totalCost')}:</span><p className="font-semibold text-blue-700 dark:text-blue-300">{formatCurrency(Number(viewing.workOrder.totalCost))}</p></div>
                <div className="bg-blue-50 dark:bg-blue-900/20 rounded p-3"><span className="text-slate-500">{t('manufacturing.workOrders.actualProducedQuantity')}:</span><p className="font-semibold text-blue-700 dark:text-blue-300">{Number(viewing.workOrder.producedQuantity) || 0}</p></div>
                <div className="bg-emerald-50 dark:bg-emerald-900/20 rounded p-3"><span className="text-slate-500">{t('manufacturing.workOrders.unitCost')}:</span><p className="font-semibold text-emerald-700 dark:text-emerald-300">{formatCurrency(Number(viewing.workOrder.producedQuantity) > 0 ? Number(viewing.workOrder.totalCost) / Number(viewing.workOrder.producedQuantity) : 0)}</p></div>
              </div>
            )}
            {viewing.workOrder.notes && (
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-3 text-sm">
                <span className="text-slate-500">{t('manufacturing.form.notes')}:</span>
                <p className="mt-1 text-slate-700 dark:text-slate-300">{viewing.workOrder.notes}</p>
              </div>
            )}
            {(viewing.workOrder.productionCosts?.length || Number(viewing.workOrder.totalCost) > 0) && (
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-1.5 text-sm">
                <h4 className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide mb-1">{t('manufacturing.workOrders.costBreakdown')}</h4>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600 dark:text-slate-300">{t('manufacturing.workOrders.materialsCost')}</span>
                  <span className="font-semibold tabular-nums">{formatCurrency(viewing.lines.reduce((s, l) => s + (Number(l.actualQuantity) || Number(l.plannedQuantity) || 0) * (Number(l.actualUnitCost) || Number(l.unitCost) || 0), 0))}</span>
                </div>
                {(viewing.workOrder.productionCosts || []).map((pc, i) => (
                  <div key={i} className="flex items-center justify-between">
                    <span className="text-slate-600 dark:text-slate-300">
                      {pc.category === 'labor' ? t('manufacturing.costs.labor') : pc.category === 'energy' ? t('manufacturing.costs.energy') : pc.category === 'packaging' ? t('manufacturing.costs.packaging') : t('manufacturing.costs.other')}
                      {pc.description ? <span className="text-slate-400 text-xs"> — {pc.description}</span> : null}
                    </span>
                    <span className="font-semibold tabular-nums">{formatCurrency(pc.amount)}</span>
                  </div>
                ))}
                <div className="border-t border-slate-200 dark:border-slate-700 pt-1.5 flex items-center justify-between">
                  <span className="font-bold text-slate-800 dark:text-slate-100">{t('manufacturing.workOrders.totalCost')}</span>
                  <span className="font-extrabold tabular-nums text-teal-700 dark:text-teal-300">{formatCurrency(Number(viewing.workOrder.totalCost) || 0)}</span>
                </div>
              </div>
            )}
            <Table<WorkOrderLine>
              data={viewing.lines}
              columns={[
                { key: 'materialName', header: t('manufacturing.bom.materialName') },
                { key: 'plannedQuantity', header: t('manufacturing.status.planned'), width: '100px' },
                {
                  key: 'actualQuantity',
                  header: t('manufacturing.status.actual'),
                  width: '120px',
                  render: (row) => isEditingActual && (viewing.workOrder.status === 'in_progress' || viewing.workOrder.status === 'completed')
                    ? <input id={`actual-qty-${row.id}`} type="number" defaultValue={row.actualQuantity ?? 0} className="w-full rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 py-1 text-sm" />
                    : row.actualQuantity !== undefined && row.actualQuantity !== null && Number(row.actualQuantity) > 0
                      ? formatCurrency(row.actualQuantity)
                      : '—',
                },
                { key: 'unitCost', header: t('manufacturing.bom.unitCost'), align: 'right' as const, render: (row) => formatCurrency(row.unitCost || 0) },
                {
                  key: 'actualUnitCost',
                  header: t('manufacturing.workOrders.actualUnitCost'),
                  align: 'right' as const,
                  width: '120px',
                  render: (row) => isEditingActual && (viewing.workOrder.status === 'in_progress' || viewing.workOrder.status === 'completed')
                    ? <input id={`actual-cost-${row.id}`} type="number" defaultValue={row.actualUnitCost ?? row.unitCost} className="w-full rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 py-1 text-sm" />
                    : row.actualUnitCost !== undefined && row.actualUnitCost !== null && Number(row.actualUnitCost) > 0
                      ? formatCurrency(row.actualUnitCost)
                      : '—',
                },
              ]}
              keyExtractor={(row) => row.id}
            />
          </div>
        )}
      </Modal>

      {/* Variance Modal */}
      <Modal
        isOpen={isVarianceOpen}
        onClose={() => { setIsVarianceOpen(false); setSelectedVarianceId(null); }}
        title={t('manufacturing.workOrders.varianceReport')}
        size="lg"
        footer={<Button variant="secondary" onClick={() => { setIsVarianceOpen(false); setSelectedVarianceId(null); }}>{t('settings.common.close')}</Button>}
      >
        {selectedVarianceId && <VarianceTable workOrderId={selectedVarianceId} companyId={companyId} />}
      </Modal>

      <DeleteWithReasonDialog
        isOpen={!!confirmDelete || !!restoreTarget}
        mode={restoreTarget ? 'restore' : 'delete'}
        onClose={() => { setConfirmDelete(null); setRestoreTarget(null); }}
        onConfirm={restoreTarget ? handleRestoreConfirm : handleDelete}
        title={restoreTarget ? t('softDelete.restoreTitle') : t('manufacturing.workOrders.deleteTitle')}
        message={restoreTarget ? `${t('softDelete.restoreTitle')} "${restoreTarget.orderNumber}"؟` : t('manufacturing.workOrders.deleteMessage')}
      />

      {/* Status Change Modal */}
      <Modal
        isOpen={!!confirmStatus}
        onClose={() => { setConfirmStatus(null); setProducedQty(''); setReturnMaterials(true); setCompletionLines([]); }}
        title={confirmStatus?.status === 'cancelled' ? t('manufacturing.status.cancel') : t('manufacturing.workOrders.changeStatus')}
        size={confirmStatus?.status === 'completed' && completionLines.length > 0 ? 'lg' : 'sm'}
        footer={
          <div className="flex items-center gap-2 justify-end w-full">
            <Button variant="secondary" onClick={() => { setConfirmStatus(null); setProducedQty(''); setReturnMaterials(true); setCompletionLines([]); }}>{t('settings.common.cancel')}</Button>
            <Button variant={confirmStatus?.status === 'cancelled' ? 'danger' : 'primary'} onClick={handleStatusChange}>
              {confirmStatus?.status === 'in_progress' ? t('manufacturing.status.startExecution') : confirmStatus?.status === 'completed' ? t('manufacturing.status.complete') : confirmStatus?.status === 'cancelled' ? t('manufacturing.status.cancel') : t('settings.common.save')}
            </Button>
          </div>
        }
      >
        {confirmStatus && (
          <div className="space-y-4">
            <p className="text-sm text-slate-600 dark:text-slate-300">
              {t('manufacturing.workOrders.changeStatusTo')} <span className="font-semibold">"{statusLabel(confirmStatus.status, t)}"</span>?
            </p>
            {/* START: explain raw-material issuance consequence */}
            {confirmStatus.status === 'in_progress' && (
              <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2">
                <Factory size={14} className="mt-0.5 shrink-0" />
                <span>{t('manufacturing.wo.startIssuesMaterials')}</span>
              </div>
            )}
            {/* CANCEL: separate action with optional material return */}
            {confirmStatus.status === 'cancelled' && (
              <div className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20 p-3 text-xs text-rose-800 dark:text-rose-300 space-y-2">
                <div className="flex items-start gap-2">
                  <XCircle size={14} className="mt-0.5 shrink-0" />
                  <span>{t('manufacturing.wo.cancelExplanation')}</span>
                </div>
                <label className="flex items-center gap-2 pt-1 cursor-pointer">
                  <input type="checkbox" checked={returnMaterials} onChange={(e) => setReturnMaterials(e.target.checked)} className="rounded" />
                  <span className="font-medium">{t('manufacturing.wo.returnMaterials')}</span>
                </label>
              </div>
            )}
            {/* COMPLETE: produced qty + actual consumption (pre-filled with
                planned = best practice) + output warehouse */}
            {confirmStatus.status === 'completed' && (
              <>
                <div>
                  <Input
                    label={t('manufacturing.workOrders.actualProducedQuantity')}
                    type="number"
                    value={producedQty}
                    onChange={(e) => setProducedQty(e.target.value)}
                    placeholder={t('manufacturing.workOrders.enterActualQuantity')}
                    helperText={t('manufacturing.workOrders.producedDefaultHint')}
                    required
                  />
                </div>
                {completionLines.length > 0 && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="block text-sm font-medium text-slate-700 dark:text-slate-200">{t('manufacturing.wo.actualConsumption')}</label>
                      <span className="text-[11px] text-teal-600 dark:text-teal-400 font-medium">{t('manufacturing.wo.actualPrefilledHint')}</span>
                    </div>
                    <div className="rounded-lg border border-slate-200 dark:border-slate-700 divide-y divide-slate-100 dark:divide-slate-800 max-h-64 overflow-y-auto">
                      {completionLines.map((l, i) => {
                        const actual = Number(l.actualQuantity) || 0;
                        const variance = Math.round((actual - l.plannedQuantity) * 10000) / 10000;
                        const variancePct = l.plannedQuantity > 0 ? Math.round((variance / l.plannedQuantity) * 10000) / 100 : 0;
                        return (
                          <div key={l.id} className="px-3 py-2.5 space-y-1.5">
                            <div className="flex items-center gap-3">
                              <span className="flex-1 text-xs font-medium text-slate-700 dark:text-slate-300 truncate" title={l.materialName}>{l.materialName}</span>
                              <span className="text-[11px] text-slate-400 tabular-nums whitespace-nowrap">
                                {t('manufacturing.status.planned')}: {l.plannedQuantity}
                              </span>
                              <input
                                type="number"
                                min="0"
                                step="any"
                                required
                                value={l.actualQuantity}
                                onChange={(e) => setCompletionLines((prev) => prev.map((x, xi) => (xi === i ? { ...x, actualQuantity: e.target.value } : x)))}
                                aria-label={`${t('manufacturing.status.actual')} — ${l.materialName}`}
                                className="w-24 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 py-1.5 text-xs tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-500"
                              />
                              <span className={`text-[11px] font-semibold tabular-nums w-16 text-left ${variance > 0 ? 'text-rose-600' : variance < 0 ? 'text-emerald-600' : 'text-slate-400'}`}>
                                {variance === 0 ? '±0' : `${variance > 0 ? '+' : ''}${variance} (${variancePct}%)`}
                              </span>
                            </div>
                            <div className="flex items-center gap-3">
                              <span className="flex-1 text-[11px] text-slate-400">
                                {t('manufacturing.bom.unitCost')}: {formatCurrency(l.unitCost)} → {t('manufacturing.workOrders.actualUnitCost')}:
                              </span>
                              <input
                                type="number"
                                min="0"
                                step="any"
                                required
                                value={String(l.actualUnitCost)}
                                onChange={(e) => setCompletionLines((prev) => prev.map((x, xi) => (xi === i ? { ...x, actualUnitCost: Number(e.target.value) || 0 } : x)))}
                                aria-label={`${t('manufacturing.workOrders.actualUnitCost')} — ${l.materialName}`}
                                className="w-24 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 py-1 text-[11px] tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-500"
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <p className="text-xs text-slate-500 mt-1.5">{t('manufacturing.wo.actualConsumptionHint')}</p>
                  </div>
                )}
                <div>
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1">{t('manufacturing.wo.outputWarehouse')}</label>
                  <WarehouseSelect
                    companyId={activeCompany?.id || ''}
                    value={outputWarehouseId}
                    onChange={(v) => setOutputWarehouseId(typeof v === 'string' ? v : '')}
                  />
                  <p className="text-xs text-slate-500 mt-1">{t('manufacturing.wo.outputWarehouseHint')}</p>
                </div>
              </>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
};

function VarianceTable({ workOrderId, companyId }: { workOrderId: string; companyId: string }) {
  const { t } = useTranslation();
  const { variances, isLoading } = useWorkOrderVariance(workOrderId, companyId);
  const activeCompany = useAppStore((state) => state.activeCompany);
  const { formatCurrency } = useFormatters(activeCompany?.id || '');
  if (isLoading) return <div className="py-8 text-center text-slate-500">{t('settings.common.loading')}</div>;
  if (variances.length === 0) return <EmptyState title={t('manufacturing.variance.emptyTitle')} description={t('manufacturing.variance.emptyDescription')} />;
  return (
    <Table
      data={variances}
      columns={[
        { key: 'materialName', header: t('manufacturing.bom.materialName') },
        { key: 'plannedQty', header: t('manufacturing.status.planned'), width: '90px' },
        { key: 'actualQty', header: t('manufacturing.status.actual'), width: '90px' },
        { key: 'varianceQty', header: t('manufacturing.variance.quantityDifference'), width: '90px', render: (row) => <span className={row.varianceQty > 0 ? 'text-rose-600' : row.varianceQty < 0 ? 'text-emerald-600' : ''}>{formatCurrency(row.varianceQty)}</span> },
        { key: 'plannedCost', header: t('manufacturing.variance.plannedCost'), align: 'right' as const, render: (row) => formatCurrency(row.plannedCost) },
        { key: 'actualCost', header: t('manufacturing.variance.actualCost'), align: 'right' as const, render: (row) => formatCurrency(row.actualCost) },
        { key: 'varianceCost', header: t('manufacturing.variance.costDifference'), align: 'right' as const, render: (row) => <span className={row.varianceCost > 0 ? 'text-rose-600 font-semibold' : row.varianceCost < 0 ? 'text-emerald-600 font-semibold' : ''}>{formatCurrency(row.varianceCost)}</span> },
      ]}
      keyExtractor={(row, i) => `${row.materialName}-${i}`}
    />
  );
}

function statusLabel(status: WorkOrder['status'], t: (key: string) => string): string {
  const labels: Record<string, string> = {
    planned: t('manufacturing.status.planned'),
    in_progress: t('manufacturing.status.inProgress'),
    completed: t('manufacturing.status.completed'),
    cancelled: t('manufacturing.status.cancelled'),
  };
  return labels[status] || status;
}

export default WorkOrdersPage;

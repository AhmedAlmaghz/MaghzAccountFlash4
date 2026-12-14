import React, { useState, useRef, useMemo, useCallback, useEffect } from 'react';
import { Users, Plus, User, Search, Wallet, CheckSquare, XCircle, Download, Printer } from 'lucide-react';
import { exportToExcel, exportToPDF } from '@/core/utils/exportEngine';
import { Card, Button, Input, Modal, Table, Pagination, PageHeader, StatsGrid } from '@/core/ui/components';
import { ConfirmDialog } from '@/core/ui/components/ConfirmDialog';
import { StatusBadge } from '@/core/ui/components/StatusBadge';
import { ActionButtons } from '@/core/ui/components/ActionButtons';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { useAppStore } from '@/core/store';
import { useFormatters } from '@/core/utils/useFormatters';
import { useEmployeesPaginated, useDepartments, useHrKpis } from '../hooks/useHr';
import type { Employee } from '../types';
import { Can } from '@/core/ui/components/PermissionGate';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useDocumentSequence } from '@/core/utils/useDocumentSequence';
import { useToastStore } from '@/core/store/toastStore';
import { DuplicateWarningDialog } from '@/core/ui/components/DuplicateWarningDialog';
import { detectDuplicates } from '@/core/utils/duplicateDetection';
import { hrApi } from '../api';

export const EmployeesPage: React.FC = () => {
  const activeCompany = useAppStore((state) => state.activeCompany);
  const companyId = activeCompany?.id || '';
  const { t } = useTranslation();
  const addToast = useToastStore((s) => s.addToast);
  const { formatCurrency } = useFormatters(activeCompany?.id || '');
  const { getNextNumber } = useDocumentSequence();
  const [isActiveFilter, setIsActiveFilter] = useState<boolean | undefined>(undefined);
  // Debounced search — every keystroke used to hit the database.
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearchQuery(searchInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchInput]);
  const employeeFilters = useMemo(() => ({ isActive: isActiveFilter, search: searchQuery || undefined }), [isActiveFilter, searchQuery]);
  const { employees, total, page, pageSize, isLoading, goToPage, changePageSize, create, update, remove } = useEmployeesPaginated(companyId, employeeFilters);
  const { departments } = useDepartments(companyId);
  const { kpis } = useHrKpis(companyId);
  const deptNameById = useMemo(() => new Map(departments.map((d) => [d.id, d.name])), [departments]);
  const resolveDepartmentName = useCallback((row: Employee) =>
    row.departmentName || (row.departmentId ? deptNameById.get(row.departmentId) : undefined) || '—',
  [deptNameById]);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  const [editing, setEditing] = useState<Employee | null>(null);
  const [viewing, setViewing] = useState<Employee | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [duplicateInputName, setDuplicateInputName] = useState('');
  const [duplicateExact, setDuplicateExact] = useState<{ name: string; code?: string } | null>(null);
  const [duplicateNear, setDuplicateNear] = useState<Array<{ name: string; code?: string; score: number }>>([]);
  const duplicateConfirmedRef = useRef(false);

  const [formData, setFormData] = useState({
    employeeNumber: '', fullName: '', nationalId: '', phone: '', email: '',
    address: '', departmentId: '', position: '', grade: '', hireDate: '', terminationDate: '', baseSalary: '',
    openingBalance: '',
    isActive: true, photoUrl: '', attachments: [] as string[],
  });
  const [attachmentInput, setAttachmentInput] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const resetForm = useCallback(() => {
    setFormData({
      employeeNumber: '', fullName: '', nationalId: '', phone: '', email: '',
      address: '', departmentId: '', position: '', grade: '', hireDate: '', terminationDate: '', baseSalary: '',
      openingBalance: '',
      isActive: true, photoUrl: '', attachments: [],
    });
    setAttachmentInput('');
    setEditing(null);
  }, []);

  const openCreate = useCallback(async () => {
    resetForm();
    if (activeCompany) {
      const seq = await getNextNumber('employee', activeCompany.id);
      if (seq?.number) setFormData(prev => ({ ...prev, employeeNumber: seq.number || '' }));
    }
    setIsModalOpen(true);
  }, [resetForm, activeCompany, getNextNumber]);

  const openEdit = useCallback((emp: Employee) => {
    setEditing(emp);
    setFormData({
      employeeNumber: emp.employeeNumber,
      fullName: emp.fullName,
      nationalId: emp.nationalId || '',
      phone: emp.phone || '',
      email: emp.email || '',
      address: emp.address || '',
      departmentId: emp.departmentId || '',
      position: emp.position || '',
      grade: emp.grade || '',
      hireDate: emp.hireDate || '',
      terminationDate: emp.terminationDate || '',
      baseSalary: emp.baseSalary !== undefined ? String(emp.baseSalary) : '',
      openingBalance: emp.openingBalancePosted ? String(emp.openingBalance || '') : '',
      isActive: emp.isActive,
      photoUrl: emp.photoUrl || '',
      attachments: emp.attachments || [],
    });
    setIsModalOpen(true);
  }, []);

  const openView = useCallback((emp: Employee) => {
    setViewing(emp);
    setIsDetailOpen(true);
  }, []);

  const closeModal = useCallback(() => {
    setIsModalOpen(false);
    resetForm();
  }, [resetForm]);

  const handleSave = async () => {
    if (!formData.employeeNumber || !formData.fullName) {
      addToast('error', t('hr.employeesPage.requiredFields') || 'يرجى ملء الحقول المطلوبة');
      return;
    }
    if (!formData.hireDate) {
      addToast('error', t('hr.employeesPage.hireDateRequired'));
      return;
    }
    if (formData.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formData.email.trim())) {
      addToast('error', t('hr.employeesPage.invalidEmail'));
      return;
    }
    if (formData.baseSalary !== '' && (Number.isNaN(Number(formData.baseSalary)) || Number(formData.baseSalary) < 0)) {
      addToast('error', t('hr.employeesPage.invalidSalary'));
      return;
    }
    if (!editing && formData.openingBalance !== '' && (Number.isNaN(Number(formData.openingBalance)) || Number(formData.openingBalance) < 0)) {
      addToast('error', t('hr.employeesPage.invalidOpeningBalance'));
      return;
    }
    if (formData.terminationDate && formData.terminationDate < formData.hireDate) {
      addToast('error', t('hr.employeesPage.invalidDates'));
      return;
    }
    const inputName = formData.fullName.trim();
    if (!duplicateConfirmedRef.current && inputName) {
      try {
        const allRes = await hrApi.getEmployees(companyId);
        if (allRes.success && allRes.data) {
          const result = detectDuplicates(inputName, allRes.data as Employee[], (e) => e.fullName, {
            excludeId: editing?.id || undefined,
            getId: (e) => e.id,
            getCode: (e) => e.employeeNumber,
            nearThreshold: 0.85,
          });
          if (result.exactMatch) {
            setDuplicateInputName(inputName);
            setDuplicateExact({ name: result.exactMatch.matchedName, code: result.exactMatch.matchedCode });
            setDuplicateNear([]);
            setDuplicateOpen(true);
            return;
          }
          if (result.nearMatches.length > 0) {
            setDuplicateInputName(inputName);
            setDuplicateExact(null);
            setDuplicateNear(result.nearMatches.map((m) => ({ name: m.matchedName, code: m.matchedCode, score: m.score })));
            setDuplicateOpen(true);
            return;
          }
        }
      } catch {
        /* فشل الفحص لا يمنع الحفظ */
      }
    }
    duplicateConfirmedRef.current = false;
    const payload = {
      companyId,
      employeeNumber: formData.employeeNumber,
      fullName: formData.fullName,
      nationalId: formData.nationalId || undefined,
      phone: formData.phone || undefined,
      email: formData.email || undefined,
      address: formData.address || undefined,
      departmentId: formData.departmentId || undefined,
      position: formData.position || undefined,
      grade: formData.grade || undefined,
      hireDate: formData.hireDate || undefined,
      terminationDate: formData.terminationDate || undefined,
      baseSalary: formData.baseSalary !== '' ? Number(formData.baseSalary) : undefined,
      openingBalance: editing ? undefined : (Number(formData.openingBalance) || 0),
      isActive: formData.isActive,
      photoUrl: formData.photoUrl || undefined,
      attachments: formData.attachments,
    };
    const res = editing ? await update(editing.id, payload) : await create(payload);
    if (res.success) {
      addToast('success', editing ? t('hr.employeesPage.updated') : t('hr.employeesPage.created'));
      setIsModalOpen(false);
      resetForm();
    } else {
      addToast('error', res.error || t('common.error'));
    }
  };

  const handleDelete = async () => {
    if (!confirmDelete) return;
    const res = await remove(confirmDelete);
    if (res.success) {
      addToast('success', t('hr.employeesPage.deleted'));
    } else {
      addToast('error', res.error || t('common.error'));
    }
    setConfirmDelete(null);
  };

  const handlePhotoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      addToast('error', t('hr.employeesPage.photoTooLarge') || 'حجم الصورة كبير جداً (الحد 2 ميجابايت)');
      return;
    }
    const reader = new FileReader();
    reader.onloadend = () => {
      setFormData((prev) => ({ ...prev, photoUrl: reader.result as string }));
    };
    reader.readAsDataURL(file);
  };

  const columns = useMemo(() => [
    { key: 'employeeNumber', header: t('hr.employeesPage.employeeNumber'), width: '120px', mobile: 'hidden' as const, render: (row: Employee) => (
      <span className="font-mono text-xs font-semibold bg-slate-50 dark:bg-slate-800 px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 flex items-center gap-1 w-fit">
        <span className="w-1.5 h-1.5 rounded-full bg-indigo-500" />
        {row.employeeNumber}
      </span>
    )},
    { key: 'fullName', header: t('hr.employeesPage.name'), mobile: 'title' as const, render: (row: Employee) => (
      <div className="flex items-center gap-2 min-w-0">
        {row.photoUrl
          ? <img src={row.photoUrl} alt="" className="w-8 h-8 rounded-full object-cover shrink-0" />
          : <div className="w-8 h-8 rounded-full bg-gradient-to-br from-indigo-500 to-indigo-600 flex items-center justify-center text-white text-xs font-bold shrink-0">{(row.fullName || '?').charAt(0).toUpperCase()}</div>}
        <span className="font-medium truncate">{row.fullName}</span>
      </div>
    )},
    { key: 'position', header: t('hr.employeesPage.position'), mobile: 'subtitle' as const },
    { key: 'departmentName', header: t('hr.employeesPage.department'), render: (row: Employee) => resolveDepartmentName(row) },
    { key: 'baseSalary', header: t('hr.employeesPage.baseSalary'), align: 'right' as const, render: (row: Employee) => <span className="tabular-nums font-medium">{formatCurrency(row.baseSalary || 0)}</span> },
    { key: 'isActive', header: t('hr.employeesPage.status'), width: '110px', mobile: 'status' as const, render: (row: Employee) => <StatusBadge status={row.isActive ? 'active' : 'inactive'} /> },
    { key: 'actions', header: '', width: '140px', mobile: 'actions' as const, render: (row: Employee) => (
      <ActionButtons onView={() => openView(row)} onEdit={() => openEdit(row)} onDelete={() => setConfirmDelete(row.id)} showPrint={false} />
    )},
  ], [t, formatCurrency, openView, openEdit, resolveDepartmentName]);

  // Full-table KPIs (getHrKpis) — page-local sums under-reported past 25 rows.
  const pageKpis = useMemo(() => {
    const active = employees.filter((e) => e.isActive).length;
    return {
      active: kpis?.activeEmployees ?? active,
      inactive: kpis?.inactiveEmployees ?? Math.max(0, total - active),
      payrollMass: kpis?.activePayrollMass ?? employees.reduce((s, e) => s + Number(e.baseSalary || 0), 0),
    };
  }, [employees, total, kpis]);

  const fetchAllForExport = useCallback(async () => {
    const res = await hrApi.getEmployees(companyId);
    return res.success && res.data ? res.data : employees;
  }, [companyId, employees]);

  const handleExportExcel = async () => {
    try {
      const rows = await fetchAllForExport();
      exportToExcel(
        rows.map((r) => ({ ...r, departmentName: resolveDepartmentName(r), isActive: r.isActive ? t('settings.common.active') : t('settings.common.inactive') })),
        [
          { key: 'employeeNumber', header: t('hr.employeesPage.employeeNumber') },
          { key: 'fullName', header: t('hr.employeesPage.fullName') },
          { key: 'position', header: t('hr.employeesPage.position') },
          { key: 'departmentName', header: t('hr.employeesPage.department') },
          { key: 'baseSalary', header: t('hr.employeesPage.baseSalary') },
          { key: 'hireDate', header: t('hr.employeesPage.hireDate') },
          { key: 'isActive', header: t('hr.employeesPage.status') },
        ],
        `employees-${new Date().toISOString().slice(0, 10)}`,
      );
    } catch {
      addToast('error', t('common.error'));
    }
  };

  const handleExportPDF = async () => {
    try {
      const rows = await fetchAllForExport();
      exportToPDF(
        rows.map((r) => ({ ...r, departmentName: resolveDepartmentName(r), isActive: r.isActive ? t('settings.common.active') : t('settings.common.inactive') })),
        [
          { key: 'employeeNumber', header: t('hr.employeesPage.employeeNumber') },
          { key: 'fullName', header: t('hr.employeesPage.fullName') },
          { key: 'position', header: t('hr.employeesPage.position') },
          { key: 'departmentName', header: t('hr.employeesPage.department') },
          { key: 'baseSalary', header: t('hr.employeesPage.baseSalary') },
          { key: 'hireDate', header: t('hr.employeesPage.hireDate') },
          { key: 'isActive', header: t('hr.employeesPage.status') },
        ],
        `employees-${new Date().toISOString().slice(0, 10)}`,
        { title: t('hr.employeesPage.title'), rtl: true },
      );
    } catch {
      addToast('error', t('common.error'));
    }
  };

  return (
    <div className="space-y-5 animate-fade-in">
      {/* Page Header */}
      <PageHeader
        icon={<Users size={22} />}
        title={t('hr.employeesPage.title')}
        subtitle={t('hr.employeesPage.subtitle')}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => void handleExportExcel()} title={t('settings.common.export')}><Download size={16} /></Button>
            <Button variant="secondary" onClick={() => void handleExportPDF()} title={t('settings.common.print')}><Printer size={16} /></Button>
            <Can action="create" module="hr">
              <Button variant="primary" leftIcon={<Plus size={16} />} onClick={openCreate} className="shadow-sm">{t('hr.employeesPage.new')}</Button>
            </Can>
          </div>
        }
      />

      {/* KPI Cards */}
      <StatsGrid
        items={[
          { label: t('hr.employeesPage.total'), value: String(total), icon: <Users size={18} />, tone: 'primary' },
          { label: t('settings.common.active'), value: String(pageKpis.active), icon: <CheckSquare size={18} />, tone: 'success' },
          { label: t('settings.common.inactive'), value: String(pageKpis.inactive), icon: <XCircle size={18} />, tone: 'danger' },
          { label: t('hr.employeesPage.payrollMass'), value: formatCurrency(pageKpis.payrollMass), icon: <Wallet size={18} />, tone: 'info' },
        ]}
      />

      {/* Toolbar */}
      <Card noPadding className="p-4 sm:p-5 border-t-2 border-indigo-500/30">
        <div className="flex flex-col lg:flex-row lg:items-center gap-3 lg:gap-4">
          <div className="relative flex-1 min-w-0 max-w-md">
            <Search size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t('hr.employeesPage.searchPlaceholder')}
              aria-label={t('hr.employeesPage.searchPlaceholder')}
              className="w-full pr-9 pl-9 py-2.5 text-sm rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-colors"
            />
            {searchInput && (
              <button onClick={() => { setSearchInput(''); setSearchQuery(''); }} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600" aria-label={t('common.clear')}><XCircle size={14} /></button>
            )}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-slate-500 font-medium">{t('hr.employeesPage.filterLabel')}:</span>
            {[
              { v: 'all', l: t('settings.common.all') },
              { v: 'active', l: t('settings.common.active') },
              { v: 'inactive', l: t('settings.common.inactive') },
            ].map((o) => (
              <button
                key={o.v}
                onClick={() => setIsActiveFilter(o.v === 'all' ? undefined : o.v === 'active')}
                className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-colors ${(isActiveFilter === undefined ? 'all' : isActiveFilter ? 'active' : 'inactive') === o.v ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm' : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-indigo-300'}`}
              >{o.l}</button>
            ))}
          </div>
          <span className="text-xs text-slate-500 mr-auto font-medium tabular-nums">{total}</span>
        </div>
      </Card>

      <Card noPadding>
        {isLoading ? (
          <div className="space-y-3 p-4">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="h-14 bg-slate-100 dark:bg-slate-800 rounded-xl animate-pulse" />
            ))}
          </div>
        ) : employees.length === 0 && !searchInput && isActiveFilter === undefined ? (
          <div className="py-8">
            <EmptyState icon="inbox" title={t('hr.employeesPage.emptyTitle')} description={t('hr.employeesPage.emptyDescription')} action={<Can action="create" module="hr"><Button variant="primary" leftIcon={<Plus size={16} />} onClick={openCreate}>{t('hr.employeesPage.new')}</Button></Can>} />
          </div>
        ) : employees.length === 0 ? (
          <div className="py-10">
            <EmptyState icon="search" title={t('sales.filter.noResults')} description={t('sales.filter.noResultsDesc')} action={
              <Button variant="secondary" onClick={() => { setSearchQuery(''); setIsActiveFilter(undefined); }}>{t('sales.filter.clearFilters')}</Button>
            } />
          </div>
        ) : (
          <Table<Employee>
            data={employees}
            columns={columns}
            keyExtractor={(row) => row.id}
            emptyMessage={t('hr.employeesPage.emptyMessage')}
          />
        )}
        <div className="border-t border-slate-200 dark:border-slate-800">
          <Pagination
            page={page}
            pageSize={pageSize}
            total={total}
            onPageChange={goToPage}
            onPageSizeChange={changePageSize}
          />
        </div>
      </Card>

      {/* Create/Edit Modal */}
      <Modal
        isOpen={isModalOpen}
        onClose={closeModal}
        title={editing ? t('hr.employeesPage.edit') : t('hr.employeesPage.new')}
        size="lg"
        footer={
          <div className="flex items-center gap-2 justify-end w-full">
            <Button variant="secondary" onClick={closeModal}>{t('settings.common.cancel')}</Button>
            <Button variant="primary" onClick={handleSave}>{t('settings.common.save')}</Button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="flex items-center gap-4">
            <div className="relative">
              <div className="w-16 h-16 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center overflow-hidden">
                {formData.photoUrl ? <img src={formData.photoUrl} alt="" className="w-full h-full object-cover" /> : <User size={32} className="text-slate-400" />}
              </div>
              <button type="button" onClick={() => fileInputRef.current?.click()} className="absolute bottom-0 left-0 bg-primary-600 text-white rounded-full p-1" title={t('hr.employeesPage.uploadPhoto') || 'تحميل صورة'}>
                <Plus size={12} />
              </button>
              {formData.photoUrl && (
                <button type="button" onClick={() => setFormData((prev) => ({ ...prev, photoUrl: '' }))} className="absolute bottom-0 right-0 bg-rose-600 text-white rounded-full p-1" title={t('hr.employeesPage.removePhoto')}>
                  <XCircle size={12} />
                </button>
              )}
              <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handlePhotoUpload} />
            </div>
            <div className="flex-1" />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Input label={t('hr.employeesPage.employeeNumber')} value={formData.employeeNumber} onChange={(e) => setFormData((prev) => ({ ...prev, employeeNumber: e.target.value }))} required />
            <Input label={t('hr.employeesPage.fullName')} value={formData.fullName} onChange={(e) => setFormData((prev) => ({ ...prev, fullName: e.target.value }))} required />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Input label={t('hr.employeesPage.nationalId')} value={formData.nationalId} onChange={(e) => setFormData((prev) => ({ ...prev, nationalId: e.target.value }))} />
            <Input label={t('hr.employeesPage.phone')} value={formData.phone} onChange={(e) => setFormData((prev) => ({ ...prev, phone: e.target.value }))} />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Input label={t('hr.employeesPage.email')} type="email" value={formData.email} onChange={(e) => setFormData((prev) => ({ ...prev, email: e.target.value }))} />
            <Input label={t('hr.employeesPage.address')} value={formData.address} onChange={(e) => setFormData((prev) => ({ ...prev, address: e.target.value }))} />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Input label={t('hr.employeesPage.position')} value={formData.position} onChange={(e) => setFormData((prev) => ({ ...prev, position: e.target.value }))} />
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1">{t('hr.employeesPage.department')}</label>
              <select value={formData.departmentId} onChange={(e) => setFormData((prev) => ({ ...prev, departmentId: e.target.value }))} className="form-control">
                <option value="">{t('hr.employeesPage.noDepartment')}</option>
                {departments.map((d) => (<option key={d.id} value={d.id}>{d.name}</option>))}
              </select>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Input label={t('hr.employeesPage.grade')} value={formData.grade} onChange={(e) => setFormData((prev) => ({ ...prev, grade: e.target.value }))} />
            <Input label={t('hr.employeesPage.baseSalary')} type="number" value={formData.baseSalary} onChange={(e) => setFormData((prev) => ({ ...prev, baseSalary: e.target.value }))} />
          </div>
          <div className="grid grid-cols-3 gap-4">
            <Input label={t('hr.employeesPage.hireDate') + ' *'} type="date" value={formData.hireDate} onChange={(e) => setFormData((prev) => ({ ...prev, hireDate: e.target.value }))} />
            <Input label={t('hr.employeesPage.terminationDate')} type="date" value={formData.terminationDate} onChange={(e) => setFormData((prev) => ({ ...prev, terminationDate: e.target.value }))} />
            <Input
              label={t('openingBalance.title')}
              type="number"
              min={0}
              step="0.01"
              disabled={!!editing}
              value={formData.openingBalance}
              onChange={(e) => setFormData((prev) => ({ ...prev, openingBalance: e.target.value }))}
              placeholder="0.00"
              helperText={editing ? t('openingBalance.postedHint') : t('openingBalance.employeeHint')}
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1">{t('hr.employeesPage.attachments')}</label>
            <div className="flex gap-2">
              <Input
                value={attachmentInput}
                onChange={(e) => setAttachmentInput(e.target.value)}
                placeholder={t('hr.employeesPage.attachmentPlaceholder')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    const v = attachmentInput.trim();
                    if (v && !formData.attachments.includes(v)) setFormData((prev) => ({ ...prev, attachments: [...prev.attachments, v] }));
                    setAttachmentInput('');
                  }
                }}
              />
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  const v = attachmentInput.trim();
                  if (v && !formData.attachments.includes(v)) setFormData((prev) => ({ ...prev, attachments: [...prev.attachments, v] }));
                  setAttachmentInput('');
                }}
              >{t('hr.employeesPage.addAttachment')}</Button>
            </div>
            {formData.attachments.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {formData.attachments.map((att) => (
                  <span key={att} className="inline-flex items-center gap-1 text-xs bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-full px-2.5 py-1">
                    {att}
                    <button type="button" onClick={() => setFormData((prev) => ({ ...prev, attachments: prev.attachments.filter((a) => a !== att) }))} aria-label={t('settings.common.delete')} className="text-rose-500 hover:text-rose-700">
                      <XCircle size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input type="checkbox" id="isActive" checked={formData.isActive} onChange={(e) => setFormData((prev) => ({ ...prev, isActive: e.target.checked }))} className="rounded" />
            <label htmlFor="isActive" className="text-sm text-slate-700 dark:text-slate-200">{t('settings.common.active')}</label>
          </div>
        </div>
      </Modal>

      {/* View Modal */}
      <Modal
        isOpen={isDetailOpen}
        onClose={() => { setIsDetailOpen(false); setViewing(null); }}
        title={t('hr.employeesPage.viewTitle')}
        size="md"
        footer={<Button variant="secondary" onClick={() => { setIsDetailOpen(false); setViewing(null); }}>{t('settings.common.close')}</Button>}
      >
        {viewing && (
          <div className="space-y-4">
            <div className="flex items-center gap-3">
              {viewing.photoUrl ? <img src={viewing.photoUrl} alt="" className="w-16 h-16 rounded-full object-cover" /> : <div className="w-16 h-16 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center"><User size={32} className="text-slate-400" /></div>}
              <div>
                <p className="text-lg font-bold text-slate-900 dark:text-slate-50">{viewing.fullName}</p>
                <p className="text-sm text-slate-500">{viewing.position || '—'} — {resolveDepartmentName(viewing)}</p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2"><span className="text-slate-500">{t('hr.employeesPage.employeeNumberLabel')}</span><p className="font-medium">{viewing.employeeNumber}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2"><span className="text-slate-500">{t('hr.employeesPage.nationalIdLabel')}</span><p className="font-medium">{viewing.nationalId || '—'}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2"><span className="text-slate-500">{t('hr.employeesPage.phoneLabel')}</span><p className="font-medium">{viewing.phone || '—'}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2"><span className="text-slate-500">{t('hr.employeesPage.emailLabel')}</span><p className="font-medium">{viewing.email || '—'}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2"><span className="text-slate-500">{t('hr.employeesPage.hireDateLabel')}</span><p className="font-medium">{viewing.hireDate || '—'}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2"><span className="text-slate-500">{t('hr.employeesPage.terminationDateLabel')}</span><p className="font-medium">{viewing.terminationDate || '—'}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2"><span className="text-slate-500">{t('hr.employeesPage.baseSalaryLabel')}</span><p className="font-medium">{formatCurrency(viewing.baseSalary || 0) || '—'}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2"><span className="text-slate-500">{t('hr.employeesPage.grade')}</span><p className="font-medium">{viewing.grade || '—'}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2"><span className="text-slate-500">{t('hr.employeesPage.department')}</span><p className="font-medium">{resolveDepartmentName(viewing)}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2"><span className="text-slate-500">{t('hr.employeesPage.statusLabel')}</span><p className="font-medium">{viewing.isActive ? t('settings.common.active') : t('settings.common.inactive')}</p></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded p-2 col-span-2"><span className="text-slate-500">{t('hr.employeesPage.address')}</span><p className="font-medium">{viewing.address || '—'}</p></div>
              {Number(viewing.openingBalance || 0) > 0 && (
                <div className="bg-slate-50 dark:bg-slate-800 rounded p-2 col-span-2"><span className="text-slate-500">{t('hr.employeesPage.openingBalanceLabel')}</span><p className="font-medium">{formatCurrency(viewing.openingBalance || 0)}</p></div>
              )}
              {viewing.attachments && viewing.attachments.length > 0 && (
                <div className="bg-slate-50 dark:bg-slate-800 rounded p-2 col-span-2">
                  <span className="text-slate-500">{t('hr.employeesPage.attachments')}</span>
                  <div className="flex flex-wrap gap-1.5 mt-1">
                    {viewing.attachments.map((att) => (
                      <span key={att} className="text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-full px-2.5 py-1">{att}</span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        isOpen={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        onConfirm={handleDelete}
        title={t('hr.employeesPage.deleteTitle')}
        message={t('hr.employeesPage.deleteConfirm')}
        variant="danger"
      />

      <DuplicateWarningDialog
        isOpen={duplicateOpen}
        onClose={() => setDuplicateOpen(false)}
        onConfirm={() => {
          duplicateConfirmedRef.current = true;
          setDuplicateOpen(false);
          void handleSave();
        }}
        inputName={duplicateInputName}
        entityLabel={t('hr.employeesPage.title')}
        exactMatch={duplicateExact}
        nearMatches={duplicateNear}
        isEdit={!!editing}
      />
    </div>
  );
};

export default EmployeesPage;

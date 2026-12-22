import { useState, useEffect } from 'react';
import { Coins, Plus, Pencil, Trash2, Save, Star, RefreshCw } from 'lucide-react';
import { Card, Button, Input, Table, ConfirmDialog, Can, PageHeader } from '@/core/ui/components';
import { useAppStore } from '@/core/store';
import { useFormatters } from '@/core/utils/useFormatters';
import { useAuthStore } from '@/modules/auth/store';
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { logAudit } from '@/core/utils/auditLogger';
import { localToday } from '@/core/utils/date';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useToastStore } from '@/core/store/toastStore';

interface Currency {
  id: string;
  code: string;
  name: string;
  symbol: string;
  exchangeRate: number;
  isDefault: boolean;
  isActive: boolean;
}

export const CurrenciesPage = () => {
  const { t } = useTranslation();
  const addToast = useToastStore((s) => s.addToast);
  const activeCompany = useAppStore((state) => state.activeCompany);
  const user = useAuthStore((state) => state.user);
  const { formatCurrency } = useFormatters(activeCompany?.id || '');
  const [currencies, setCurrencies] = useState<Currency[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState<string | null>(null);
  const [formData, setFormData] = useState<Partial<Currency>>({ code: '', name: '', symbol: '', exchangeRate: 1, isActive: true });
  // Phase 2 (IAS 21): period-end revaluation of open foreign balances.
  const [revalDate, setRevalDate] = useState<string>(() => localToday());
  const [isRevaluing, setIsRevaluing] = useState(false);

  const handleRevalue = async () => {
    if (!activeCompany?.id || !user?.id) return;
    setIsRevaluing(true);
    try {
      const { accountingApi } = await import('@/modules/accounting/api');
      const res = await accountingApi.revalueForeignBalances(activeCompany.id, user.id, revalDate || undefined);
      if (!res.success) {
        addToast('error', res.error || t('settings.currencies.saveError'));
        return;
      }
      const d = res.data;
      if (!d || d.lines === 0) {
        addToast('success', t('settings.currencies.revalueEmpty'));
      } else {
        addToast('success', t('settings.currencies.revalueDone', { lines: d.lines, ref: d.reference }));
      }
      await logAudit({
        userId: user.id,
        username: user.username,
        action: 'post',
        tableName: 'fx_revaluation',
        recordId: d?.reference || revalDate,
        recordLabel: `gain=${d?.gain} loss=${d?.loss}`,
        companyId: activeCompany.id,
      });
    } catch {
      addToast('error', t('settings.currencies.saveError'));
    } finally {
      setIsRevaluing(false);
    }
  };

  const loadData = async () => {
    if (!activeCompany?.id) return;
    setIsLoading(true);
    try {
      // Phase-95: typed all-currencies read on desktop (incl. inactive).
      type CurrencyRow = { id: string; code: string; name: string; symbol: string; exchange_rate: string | number; is_default: boolean; is_active: boolean };
      let rows: CurrencyRow[] | undefined;
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.core : undefined;
        if (!surface?.getAllCurrencies) return;
        const res = await surface.getAllCurrencies({});
        if (res.success && res.rows) rows = res.rows as unknown as CurrencyRow[];
      } else {
        const adapter = await getDbAdapter();
        const result = await adapter.query<CurrencyRow>(`SELECT * FROM currencies WHERE company_id = $1`, [activeCompany.id]);
        if (result.success && result.rows) rows = result.rows;
      }
      if (rows) {
        setCurrencies(rows.map((row) => ({
          id: row.id,
          code: row.code,
          name: row.name,
          symbol: row.symbol,
          exchangeRate: Number(row.exchange_rate),
          isDefault: row.is_default,
          isActive: row.is_active,
        })));
      }
    } catch {
      // Error handled by caller
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => { loadData(); }, [activeCompany?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSave = async () => {
    if (!activeCompany?.id || !formData.code || !formData.name) {
      addToast('error', t('settings.currencies.codeAndNameRequired'));
      return;
    }
    if (formData.code && formData.code.length !== 3) {
      addToast('error', t('settings.currencies.codeLength'));
      return;
    }
    setIsSaving(true);
    try {
      // Phase-95: typed create/update on desktop (session company +
      // settings.edit permission enforced main-side).
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.core : undefined;
        if (!surface?.createCurrency || !surface?.updateCurrency) {
          addToast('error', t('settings.currencies.saveError'));
          return;
        }
        const res = editingId
          ? await surface.updateCurrency({
              id: editingId,
              code: formData.code ?? null,
              name: formData.name ?? null,
              symbol: formData.symbol ?? null,
              exchangeRate: formData.exchangeRate ?? null,
              isDefault: Boolean(formData.isDefault),
              isActive: formData.isActive ?? null,
            })
          : await surface.createCurrency({
              code: formData.code,
              name: formData.name,
              symbol: formData.symbol ?? null,
              exchangeRate: formData.exchangeRate ?? 0,
              isDefault: false,
            });
        if (!res.success) {
          addToast('error', res.error || t('settings.currencies.saveError'));
          return;
        }
      } else {
        const adapter = await getDbAdapter();

        if (editingId) {
          await adapter.query(
            `UPDATE currencies SET code = $1, name = $2, symbol = $3, exchange_rate = $4, is_active = $5 WHERE id = $6 AND company_id = $7`,
            [formData.code, formData.name, formData.symbol, formData.exchangeRate, formData.isActive, editingId, activeCompany.id]
          );
        } else {
          await adapter.query(
            `INSERT INTO currencies (id, company_id, code, name, symbol, exchange_rate, is_default, is_active, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [crypto.randomUUID(), activeCompany.id, formData.code, formData.name, formData.symbol, formData.exchangeRate, false, formData.isActive, new Date().toISOString()]
          );
        }
      }

      await logAudit({
        userId: user?.id || 'system',
        username: user?.username,
        action: editingId ? 'update' : 'create',
        tableName: 'currencies',
        recordId: editingId || 'new',
        recordLabel: formData.code ? `${formData.code} - ${formData.name}` : formData.name,
        companyId: activeCompany.id,
      });
      addToast('success', t(editingId ? 'settings.currencies.updated' : 'settings.currencies.created'));
      setEditingId(null); setFormData({ code: '', name: '', symbol: '', exchangeRate: 1, isActive: true }); loadData();
    } catch {
      addToast('error', t('settings.currencies.saveError'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleSetDefault = async (id: string) => {
    if (!activeCompany?.id) return;
    setIsSaving(true);
    try {
      // Phase-95: atomic clear-then-set on desktop (one transaction).
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.core : undefined;
        if (!surface?.setDefaultCurrency) {
          addToast('error', t('settings.currencies.saveError'));
          return;
        }
        const res = await surface.setDefaultCurrency({ id });
        if (!res.success) {
          addToast('error', res.error || t('settings.currencies.saveError'));
          return;
        }
      } else {
        const adapter = await getDbAdapter();
        await adapter.query(`UPDATE currencies SET is_default = false WHERE company_id = $1`, [activeCompany.id]);
        await adapter.query(`UPDATE currencies SET is_default = true WHERE id = $1 AND company_id = $2`, [id, activeCompany.id]);
      }
      await logAudit({
        userId: user?.id || 'system',
        username: user?.username,
        action: 'update',
        tableName: 'currencies',
        recordId: id,
        recordLabel: 'Set as default currency',
        companyId: activeCompany.id,
      });
      addToast('success', t('settings.currencies.setDefaultSuccess'));
      loadData();
    } catch {
      addToast('error', t('settings.currencies.saveError'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!activeCompany?.id) return;
    setIsSaving(true);
    try {
      // Phase-95: typed delete on desktop.
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.core : undefined;
        if (!surface?.deleteCurrency) {
          addToast('error', t('settings.currencies.deleteError'));
          return;
        }
        const res = await surface.deleteCurrency({ id });
        if (!res.success) {
          addToast('error', res.error || t('settings.currencies.deleteError'));
          return;
        }
      } else {
        const adapter = await getDbAdapter();
        await adapter.query(`DELETE FROM currencies WHERE id = $1 AND company_id = $2`, [id, activeCompany.id]);
      }
      await logAudit({
        userId: user?.id || 'system',
        username: user?.username,
        action: 'delete',
        tableName: 'currencies',
        recordId: id,
        companyId: activeCompany.id,
      });
      addToast('success', t('settings.currencies.deleted'));
      setShowDeleteConfirm(null); loadData();
    } catch {
      addToast('error', t('settings.currencies.deleteError'));
    } finally {
      setIsSaving(false);
    }
  };

  const columns = [
    { key: 'code', header: t('settings.currencies.code'), width: '80px', mobile: 'subtitle' as const },
    { key: 'name', header: t('settings.currencies.name'), mobile: 'title' as const },
    { key: 'symbol', header: t('settings.currencies.symbol'), width: '80px' },
    { key: 'exchangeRate', header: t('settings.currencies.exchangeRate'), render: (row: Currency) => formatCurrency(row.exchangeRate) },
    { key: 'isDefault', header: t('settings.currencies.default'), render: (row: Currency) => row.isDefault ? <Star size={16} className="text-gold-500 fill-gold-500" /> : null },
    { key: 'actions', header: '', mobile: 'actions' as const, render: (row: Currency) => (
      <div className="flex items-center gap-1">
        {!row.isDefault && (
          <Button size="sm" variant="ghost" onClick={() => handleSetDefault(row.id)} title={t('settings.currencies.setDefault')}>
            <Star size={14} className="text-gold-500" />
          </Button>
        )}
        <Can action="edit" module="settings">
          <Button size="sm" variant="ghost" onClick={() => { setEditingId(row.id); setFormData(row); }}>
            <Pencil size={14} className="text-amber-600" />
          </Button>
        </Can>
        <Can action="delete" module="settings">
          <Button size="sm" variant="ghost" onClick={() => setShowDeleteConfirm(row.id)}>
            <Trash2 size={14} className="text-rose-600" />
          </Button>
        </Can>
      </div>
    )},
  ];

  return (
    <div className="space-y-5 animate-fade-in">
      <PageHeader
        title={t('settings.currencies.title')}
        subtitle={t('settings.currencies.subtitle')}
        icon={<Coins size={22} />}
        actions={
          <Can action="create" module="settings">
            <Button variant="primary" leftIcon={<Plus size={16} />} onClick={() => { setEditingId(null); setFormData({ code: '', name: '', symbol: '', exchangeRate: 1, isActive: true }); }}>
              {t('settings.currencies.new')}
            </Button>
          </Can>
        }
      />

      <Card>
        {(editingId !== null || formData.code) && (
          <div className="mb-4 p-4 bg-slate-50 dark:bg-slate-800/50 rounded-lg space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <Input label={t('settings.currencies.code')} value={formData.code} onChange={e => setFormData(p => ({ ...p, code: e.target.value }))} />
              <Input label={t('settings.currencies.name')} value={formData.name} onChange={e => setFormData(p => ({ ...p, name: e.target.value }))} />
              <Input label={t('settings.currencies.symbol')} value={formData.symbol} onChange={e => setFormData(p => ({ ...p, symbol: e.target.value }))} />
              <Input label={t('settings.currencies.exchangeRate')} type="number" value={String(formData.exchangeRate)} onChange={e => setFormData(p => ({ ...p, exchangeRate: Number(e.target.value) }))} />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => { setEditingId(null); setFormData({ code: '', name: '', symbol: '', exchangeRate: 1, isActive: true }); }}>{t('settings.common.cancel')}</Button>
              <Button variant="primary" leftIcon={<Save size={16} />} onClick={handleSave} isLoading={isSaving}>{t('settings.common.save')}</Button>
            </div>
          </div>
        )}

        <Table<Currency>
          data={currencies}
          columns={columns}
          keyExtractor={(row) => row.id}
          isLoading={isLoading}
          emptyMessage={t('settings.currencies.empty')}
        />
      </Card>

      <Card>
        <h3 className="font-semibold text-slate-900 dark:text-slate-50">{t('settings.currencies.revalueTitle')}</h3>
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{t('settings.currencies.revalueDesc')}</p>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div>
            <label className="mb-1.5 block text-sm font-medium">{t('settings.currencies.revalueDate')}</label>
            <input
              type="date"
              value={revalDate}
              onChange={(e) => setRevalDate(e.target.value)}
              className="form-control"
            />
          </div>
          <Can action="post" module="accounting">
            <Button variant="secondary" leftIcon={<RefreshCw size={16} />} onClick={handleRevalue} isLoading={isRevaluing}>
              {t('settings.currencies.revalueRun')}
            </Button>
          </Can>
        </div>
      </Card>

      <ConfirmDialog isOpen={!!showDeleteConfirm} onClose={() => setShowDeleteConfirm(null)} onConfirm={() => showDeleteConfirm && handleDelete(showDeleteConfirm)} title={t('settings.currencies.deleteTitle')} message={t('settings.currencies.deleteMessage')} confirmText={t('settings.common.delete')} variant="danger" />
    </div>
  );
};

export default CurrenciesPage;

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Trash2, RotateCcw, Search } from 'lucide-react';
import { Card, Button, DynamicTable, PageHeader, DeleteWithReasonDialog } from '@/core/ui/components';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useFormatters } from '@/core/utils/useFormatters';
import { useUserMap } from '@/core/utils/useUserMap';
import { useToastStore } from '@/core/store/toastStore';
import {
  listDeletedDocuments,
  restoreSoftDeletedDocument,
  SOFT_DELETED_ROW_CLASS,
  type DeletedDocument,
  type SoftDeletableDocumentType,
} from '@/core/utils/softDelete';

const DOCUMENT_TYPES: SoftDeletableDocumentType[] = [
  'transaction',
  'receipt_voucher',
  'payment_voucher',
  'sales_invoice',
  'purchase_invoice',
  'sales_return',
  'purchase_return',
  'work_order',
];

/**
 * Deleted-documents register (سجل المستندات المحذوفة) — the review/control
 * surface for soft deletes (migration 0018). Every row is a document that
 * was soft-deleted with a mandatory reason; rows render in red with
 * strikethrough, are excluded from all lists/reports/totals by default, and
 * can be restored (with a recorded restore reason) by holders of the
 * module's delete permission (enforced again in the main process).
 */
export const DeletedDocumentsPage: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const addToast = useToastStore((s) => s.addToast);
  const activeCompany = useAppStore((state) => state.activeCompany);
  const user = useAuthStore((state) => state.user);
  const hasPermission = useAuthStore((state) => state.hasPermission);
  const { formatCurrency, formatDateTime } = useFormatters(activeCompany?.id || '');
  const { getUserName } = useUserMap();
  const companyId = activeCompany?.id || '';

  const hasAuditPermission = hasPermission('settings.audit_log') || hasPermission('settings.edit');

  const [documents, setDocuments] = useState<DeletedDocument[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<string>('');
  const [search, setSearch] = useState('');
  const [restoreTarget, setRestoreTarget] = useState<DeletedDocument | null>(null);

  const load = useCallback(async () => {
    if (!companyId) return;
    setIsLoading(true);
    setLoadError(null);
    const res = await listDeletedDocuments(companyId, (typeFilter || null) as SoftDeletableDocumentType | null);
    setIsLoading(false);
    if (res.success) {
      setDocuments(res.data || []);
    } else {
      setLoadError(res.error || t('common.error'));
      setDocuments([]);
    }
  }, [companyId, typeFilter, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const visibleDocuments = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return documents;
    return documents.filter(
      (d) =>
        (d.documentNumber || '').toLowerCase().includes(q) ||
        (d.deletedReason || '').toLowerCase().includes(q),
    );
  }, [documents, search]);

  const typeLabel = (type: SoftDeletableDocumentType) => t(`softDelete.types.${type}`);

  const columns = useMemo(
    () => [
      {
        key: 'documentType',
        header: t('softDelete.columns.type'),
        mobile: 'subtitle' as const,
        render: (row: DeletedDocument) => <span className="font-medium">{typeLabel(row.documentType)}</span>,
      },
      {
        key: 'documentNumber',
        header: t('softDelete.columns.number'),
        mobile: 'title' as const,
        render: (row: DeletedDocument) => <span className="font-medium">{row.documentNumber || '—'}</span>,
      },
      {
        key: 'documentDate',
        header: t('accounting.date'),
        mobile: 'meta' as const,
        render: (row: DeletedDocument) => (row.documentDate ? formatDateTime(row.documentDate) : '—'),
      },
      {
        key: 'amount',
        header: t('accounting.amount'),
        align: 'right' as const,
        mobile: 'meta' as const,
        render: (row: DeletedDocument) => (row.amount === null ? '—' : formatCurrency(row.amount)),
      },
      {
        key: 'deletedAt',
        header: t('softDelete.columns.deletedAt'),
        mobile: 'meta' as const,
        render: (row: DeletedDocument) => (row.deletedAt ? formatDateTime(row.deletedAt) : '—'),
      },
      {
        key: 'deletedBy',
        header: t('softDelete.columns.deletedBy'),
        mobile: 'meta' as const,
        render: (row: DeletedDocument) => (
          <span className="text-xs">{row.deletedBy ? getUserName(row.deletedBy) : '—'}</span>
        ),
      },
      {
        key: 'deletedReason',
        header: t('softDelete.reasonLabel'),
        mobile: 'meta' as const,
        render: (row: DeletedDocument) => <span title={row.deletedReason || ''}>{row.deletedReason || '—'}</span>,
      },
      {
        key: 'actions',
        header: '',
        mobile: 'actions' as const,
        render: (row: DeletedDocument) => (
          <Button
            size="sm"
            variant="ghost"
            title={t('softDelete.restore')}
            aria-label={t('softDelete.restore')}
            onClick={() => setRestoreTarget(row)}
            className="text-blue-600 hover:text-blue-700 hover:bg-blue-50"
          >
            <RotateCcw size={14} />
          </Button>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, formatCurrency, formatDateTime, getUserName],
  );

  if (!hasAuditPermission) {
    return (
      <div className="flex flex-col items-center justify-center h-96 gap-4">
        <div className="w-16 h-16 rounded-2xl bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center">
          <Trash2 size={28} className="text-amber-600" />
        </div>
        <h2 className="text-xl font-bold text-slate-900 dark:text-slate-50">{t('auth.auditLog.noPermissionTitle')}</h2>
        <p className="text-sm text-slate-500 dark:text-slate-400 text-center max-w-md">
          {t('auth.auditLog.noPermissionDesc')} <code className="bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 rounded text-xs">settings.audit_log</code>.
        </p>
        <Button variant="secondary" onClick={() => navigate('/')}>{t('auth.auditLog.backHome')}</Button>
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        icon={<Trash2 size={22} />}
        title={t('softDelete.deletedDocuments')}
        subtitle={t('softDelete.registerSubtitle')}
        actions={
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search size={14} className="absolute start-2 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('search')}
                className="input text-sm ps-7"
              />
            </div>
            <select
              className="input text-sm"
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              title={t('softDelete.columns.type')}
            >
              <option value="">{t('accounting.all')}</option>
              {DOCUMENT_TYPES.map((type) => (
                <option key={type} value={type}>{typeLabel(type)}</option>
              ))}
            </select>
          </div>
        }
      />

      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 dark:bg-rose-950/30 dark:border-rose-900 px-4 py-3 text-sm text-rose-700 dark:text-rose-300">
          {loadError}
        </div>
      )}

      <Card noPadding>
        {documents.length === 0 && !isLoading ? (
          <div className="py-8">
            <EmptyState icon="inbox" title={t('softDelete.deletedDocuments')} description={t('softDelete.noDeleted')} />
          </div>
        ) : (
          <DynamicTable<DeletedDocument>
            tableKey="settings.deletedDocuments"
            data={visibleDocuments}
            columns={columns}
            keyExtractor={(row) => `${row.documentType}:${row.id}`}
            isLoading={isLoading}
            emptyMessage={t('softDelete.noDeleted')}
            serverPaginated
            rowClassName={() => SOFT_DELETED_ROW_CLASS}
          />
        )}
      </Card>

      <DeleteWithReasonDialog
        isOpen={!!restoreTarget}
        mode="restore"
        onClose={() => setRestoreTarget(null)}
        onConfirm={async (reason) => {
          if (!restoreTarget) return;
          const res = await restoreSoftDeletedDocument(companyId, restoreTarget.documentType, restoreTarget.id, reason, {
            userId: user?.id,
            username: user?.username,
          });
          if (res.success) {
            addToast('success', t('softDelete.restored'));
            await load();
          } else {
            addToast('error', res.error || t('common.error'));
          }
          setRestoreTarget(null);
        }}
        title={t('softDelete.restoreTitle')}
        message={restoreTarget ? `${t('softDelete.restoreTitle')} "${restoreTarget.documentNumber}"؟` : undefined}
      />
    </div>
  );
};

export default DeletedDocumentsPage;

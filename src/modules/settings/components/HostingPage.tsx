import React, { useCallback, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import {
  CheckCircle2,
  CreditCard,
  Database,
  Download,
  ExternalLink,
  LifeBuoy,
  Loader2,
  RefreshCw,
  Server,
  Users,
  Wallet,
} from 'lucide-react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useAppStore } from '@/core/store';
import { getRuntimeContext, isManaged } from '@/core/runtime/appMode';
import { Card, CardTitle, CardDescription, Button } from '@/core/ui/components';
import { SettingsHeader } from './SettingsHeader';
import { ManagedJobsCard } from './ManagedJobsCard';
import { useToastStore } from '@/core/store/toastStore';
import { readBackupRows, downloadEnvelopeText } from '@/core/backup/backupService';

/**
 * Hosting & plan page (managed mode only).
 *
 * Everything shown here comes from the server-owned runtime context —
 * the app never talks to the platform directly from the browser and holds
 * no billing or database credentials. Actions (upgrade, invoices, support)
 * are plain links to the platform console.
 */
export const HostingPage: React.FC = () => {
  const { t } = useTranslation();
  const addToast = useToastStore((s) => s.addToast);
  const company = useAppStore((s) => s.activeCompany);
  const [exporting, setExporting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [, setTick] = useState(0);

  const ctx = getRuntimeContext();
  const tenant = ctx?.tenant;
  const status = tenant?.status || 'active';
  const consoleUrl = ctx?.platform?.consoleUrl;
  const supportUrl = ctx?.branding?.supportUrl || consoleUrl;
  const usage = ctx?.usage;
  const limits = ctx?.limits || {};

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const { ensureRuntimeContext } = await import('@/core/runtime/appMode');
      await ensureRuntimeContext({ force: true });
      setTick((n) => n + 1);
    } catch {
      addToast('error', t('managed.errors.platformUnavailable'));
    } finally {
      setRefreshing(false);
    }
  }, [addToast, t]);

  const handleExport = useCallback(async () => {
    if (!company?.id) return;
    setExporting(true);
    try {
      const { tables, warnings } = await readBackupRows(company.id);
      const payload = {
        format: 'maghz-backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        companyId: company.id,
        companyName: company.name,
        tables,
      };
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const res = await downloadEnvelopeText(`maghz-backup-${stamp}.json`, JSON.stringify(payload));
      if (warnings.length > 0) {
        addToast('warning', t('managed.hosting.exportWarnings', { count: warnings.length }));
      } else if (res.savedToDevice) {
        addToast('success', t('managed.hosting.exportDone'));
      }
    } catch (err) {
      addToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }, [company?.id, company?.name, addToast, t]);

  if (!isManaged()) return <Navigate to="/settings/database" replace />;

  const statusLabelKey = `managed.status.${status}`;
  const usedUsd = usage?.aiUsedUsd ?? 0;
  const allowanceUsd = usage?.aiAllowanceUsd ?? 0;
  const remainingUsd = Math.max(0, allowanceUsd - usedUsd);
  const pct = allowanceUsd > 0 ? Math.min(100, Math.round((usedUsd / allowanceUsd) * 100)) : 0;
  const renewsAt = tenant?.plan?.renewsAt || tenant?.plan?.trialEndsAt || usage?.periodEnd || null;
  const renewsLabel = renewsAt ? new Date(renewsAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—';

  return (
    <div className="space-y-6">
      <SettingsHeader
        title={t('managed.hosting.title')}
        subtitle={t('managed.hosting.subtitle')}
        icon={Server}
        color="from-indigo-600 via-indigo-500 to-sky-600"
        action={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void handleRefresh()}
            isLoading={refreshing}
            leftIcon={<RefreshCw size={14} />}
          >
            {t('managed.hosting.refresh')}
          </Button>
        }
      />

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <div className="flex items-start justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <CreditCard size={18} className="text-indigo-600" />
                {t('managed.hosting.plan')}
              </CardTitle>
              <CardDescription className="mt-1">{t('managed.hosting.planDesc')}</CardDescription>
            </div>
          </div>
          <div className="mt-4 space-y-3 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-zinc-500 dark:text-zinc-400">{t('managed.hosting.planName')}</span>
              <span className="font-semibold text-zinc-900 dark:text-zinc-50">
                {tenant?.plan?.name || t('managed.hosting.noPlan')}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-500 dark:text-zinc-400">{t('managed.hosting.status')}</span>
              <span
                className={
                  status === 'suspended' || status === 'archived'
                    ? 'font-semibold text-rose-600 dark:text-rose-400'
                    : status === 'past_due'
                      ? 'font-semibold text-amber-600 dark:text-amber-400'
                      : 'font-semibold text-emerald-600 dark:text-emerald-400'
                }
              >
                {t(statusLabelKey)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-500 dark:text-zinc-400">{t('managed.hosting.renewsAt')}</span>
              <span className="font-semibold text-zinc-900 dark:text-zinc-50" dir="ltr">{renewsLabel}</span>
            </div>
            {tenant?.slug && (
              <div className="flex items-center justify-between">
                <span className="text-zinc-500 dark:text-zinc-400">{t('managed.hosting.workspace')}</span>
                <span className="font-mono text-xs text-zinc-700 dark:text-zinc-300" dir="ltr">{tenant.slug}</span>
              </div>
            )}
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            {consoleUrl && (
              <a
                href={consoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
              >
                <ExternalLink size={14} /> {t('managed.hosting.openConsole')}
              </a>
            )}
            {supportUrl && (
              <a
                href={supportUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 px-3 py-2 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800"
              >
                <LifeBuoy size={14} /> {t('managed.hosting.support')}
              </a>
            )}
          </div>
        </Card>

        <Card>
          <CardTitle className="flex items-center gap-2">
            <Wallet size={18} className="text-emerald-600" />
            {t('managed.hosting.aiCredits')}
          </CardTitle>
          <CardDescription className="mt-1">{t('managed.hosting.aiCreditsDesc')}</CardDescription>
          <div className="mt-4 space-y-2">
            <div className="flex items-baseline justify-between">
              <span className="text-2xl font-extrabold text-zinc-900 dark:text-zinc-50" dir="ltr">
                ${remainingUsd.toFixed(2)}
              </span>
              <span className="text-xs text-zinc-500 dark:text-zinc-400" dir="ltr">
                {t('managed.ai.remainingOf', { allowance: `$${allowanceUsd.toFixed(2)}`, used: `$${usedUsd.toFixed(2)}` })}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
              <div
                className={pct >= 100 ? 'h-full rounded-full bg-rose-500' : pct >= 80 ? 'h-full rounded-full bg-amber-500' : 'h-full rounded-full bg-emerald-500'}
                style={{ width: `${pct}%` }}
              />
            </div>
            {usage?.periodEnd && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {t('managed.ai.resetsAt', { date: new Date(usage.periodEnd).toLocaleDateString() })}
              </p>
            )}
            {remainingUsd <= 0 && allowanceUsd > 0 && (
              <p className="text-xs font-medium text-rose-600 dark:text-rose-400">{t('managed.ai.exhausted')}</p>
            )}
          </div>
        </Card>

        <Card>
          <CardTitle className="flex items-center gap-2">
            <Users size={18} className="text-sky-600" />
            {t('managed.hosting.usage')}
          </CardTitle>
          <CardDescription className="mt-1">{t('managed.hosting.usageDesc')}</CardDescription>
          <div className="mt-4 space-y-3 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-zinc-500 dark:text-zinc-400">{t('managed.hosting.users')}</span>
              <span className="font-semibold text-zinc-900 dark:text-zinc-50" dir="ltr">
                {limits.users ? `≤ ${limits.users}` : '—'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-500 dark:text-zinc-400">{t('managed.hosting.companies')}</span>
              <span className="font-semibold text-zinc-900 dark:text-zinc-50" dir="ltr">
                {limits.companies ? `≤ ${limits.companies}` : '—'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-500 dark:text-zinc-400">{t('managed.hosting.branches')}</span>
              <span className="font-semibold text-zinc-900 dark:text-zinc-50" dir="ltr">
                {limits.branches ? `≤ ${limits.branches}` : '—'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-500 dark:text-zinc-400">{t('managed.hosting.maxTokens')}</span>
              <span className="font-semibold text-zinc-900 dark:text-zinc-50" dir="ltr">
                {limits.maxTokensPerRequest ? limits.maxTokensPerRequest.toLocaleString() : '—'}
              </span>
            </div>
            {limits.sandboxMinutes !== undefined && (
              <div className="flex items-center justify-between">
                <span className="text-zinc-500 dark:text-zinc-400">{t('managed.hosting.sandboxMinutes')}</span>
                <span className="font-semibold text-zinc-900 dark:text-zinc-50" dir="ltr">
                  {limits.sandboxMinutes
                    ? typeof ctx?.usage?.sandbox?.usedMinutes === 'number'
                      ? `${ctx.usage.sandbox.usedMinutes} / ${limits.sandboxMinutes}`
                      : `≤ ${limits.sandboxMinutes}`
                    : '—'}
                </span>
              </div>
            )}
          </div>
        </Card>

        <Card>
          <CardTitle className="flex items-center gap-2">
            <Database size={18} className="text-violet-600" />
            {t('managed.hosting.data')}
          </CardTitle>
          <CardDescription className="mt-1">{t('managed.hosting.dataDesc')}</CardDescription>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleExport()}
              isLoading={exporting}
              leftIcon={<Download size={14} />}
            >
              {t('managed.hosting.exportBackup')}
            </Button>
            <Link
              to="/settings/backup"
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 px-3 py-2 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800"
            >
              {t('managed.hosting.backupPage')}
            </Link>
          </div>
          {ctx?.features?.resetData !== true && (
            <p className="mt-3 flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
              <CheckCircle2 size={13} className="text-emerald-500" />
              {t('managed.hosting.resetManagedByPlatform')}
            </p>
          )}
          {exporting && (
            <p className="mt-2 flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
              <Loader2 size={13} className="animate-spin" /> {t('managed.hosting.exporting')}
            </p>
          )}
        </Card>
      </div>

      {ctx?.features?.sandboxJobs === true && <ManagedJobsCard />}
    </div>
  );
};

export default HostingPage;

import React from 'react';
import { AlertTriangle, Archive, CheckCircle2, Circle, ExternalLink, Loader2, RefreshCw, Server } from 'lucide-react';
import { Button } from '@/core/ui/components';
import { useTranslation } from '@/core/i18n/useTranslation';
import { getRuntimeContext } from '@/core/runtime/appMode';

/**
 * Full-screen states for managed hosting, shown BEFORE any database call:
 *   - provisioning : workspace is being created (polls runtime-config)
 *   - archived     : workspace was archived — no data access at all
 *   - boot error   : runtime context could not be loaded (fail-closed)
 *
 * Self-hosted deployments never reach these screens.
 */

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
      <div className="max-w-md w-full text-center space-y-6">{children}</div>
    </div>
  );
}

const STEP_DEFAULT_LABELS: Record<string, string> = {
  'neon-database': 'Create database',
  migrate: 'Prepare tables and initial data',
  'vercel-project': 'Create hosting project',
  'vercel-env': 'Configure environment',
  'vercel-domain': 'Link domain',
  deploy: 'Deploy application',
  'ai-budget': 'Activate AI credits budget',
  activate: 'Activate workspace',
  notify: 'Send sign-in details',
};

export function ManagedProvisioningScreen({ onRetry, retrying }: { onRetry?: () => void; retrying?: boolean }) {
  const { t } = useTranslation();
  const ctx = getRuntimeContext();
  const provisioning = ctx?.provisioning || null;
  const planned = provisioning?.plannedSteps || [];
  const completedList = provisioning?.completedSteps || [];
  const completedSet = new Set(completedList);
  const currentStep = provisioning?.currentStep || null;
  const failedStep = provisioning?.failedStep || null;
  const failed = provisioning?.state === 'failed' || Boolean(failedStep) || ctx?.tenant?.status === 'failed';
  const supportUrl = ctx?.branding?.supportUrl || ctx?.platform?.consoleUrl;
  const total = planned.length;
  const doneCount = planned.filter((s) => completedSet.has(s)).length;
  const percent = total > 0 ? Math.min(100, Math.round((doneCount / total) * 100)) : 0;

  return (
    <Shell>
      <div className={`w-16 h-16 rounded-full flex items-center justify-center mx-auto ${failed ? 'bg-amber-100 dark:bg-amber-900/30' : 'bg-indigo-100 dark:bg-indigo-900/30'}`}>
        {failed
          ? <AlertTriangle size={30} className="text-amber-600 dark:text-amber-400" />
          : <Server size={30} className="text-indigo-600 dark:text-indigo-400" />}
      </div>
      <div>
        <h1 className="text-xl font-bold text-slate-900 dark:text-slate-50 mb-2">
          {failed ? t('managed.provisioning.failedTitle') : t('managed.provisioning.title')}
        </h1>
        <p className="text-slate-500 dark:text-slate-400">
          {failed ? t('managed.provisioning.failedDesc') : t('managed.provisioning.desc')}
        </p>
      </div>

      {total > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 text-start space-y-3">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>{t('managed.provisioning.progressLabel')}</span>
            <span dir="ltr">{doneCount} / {total} ({percent}%)</span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${failed ? 'bg-amber-500' : 'bg-indigo-600'}`}
              style={{ width: `${percent}%` }}
            />
          </div>
          <ul className="space-y-2 text-sm">
            {planned.map((name) => {
              const isDone = completedSet.has(name);
              const isCurrent = !isDone && !failedStep && currentStep === name;
              const isFailed = name === failedStep;
              return (
                <li
                  key={name}
                  className={`flex items-center gap-2 ${isDone ? 'text-emerald-700 dark:text-emerald-400' : isFailed ? 'text-rose-600 dark:text-rose-400' : isCurrent ? 'text-slate-900 dark:text-slate-100 font-medium' : 'text-slate-400 dark:text-slate-500'}`}
                >
                  {isDone
                    ? <CheckCircle2 size={16} className="shrink-0" />
                    : isFailed
                      ? <AlertTriangle size={16} className="shrink-0" />
                      : isCurrent
                        ? <Loader2 size={16} className="shrink-0 animate-spin" />
                        : <Circle size={16} className="shrink-0" />}
                  <span>{t(`managed.provisioning.steps.${name}`, { default: STEP_DEFAULT_LABELS[name] || name })}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-center gap-3">
        {failed && supportUrl && (
          <a
            href={supportUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
          >
            <ExternalLink size={15} /> {t('managed.provisioning.contactSupport')}
          </a>
        )}
        {onRetry && (
          <Button variant="secondary" leftIcon={<RefreshCw size={16} />} onClick={onRetry} isLoading={retrying}>
            {t('common.retry')}
          </Button>
        )}
      </div>
      {!failed && (
        <div className="flex items-center justify-center gap-2 text-sm text-slate-500 dark:text-slate-400">
          <Loader2 size={16} className="animate-spin" />
          <span>{t('managed.provisioning.checking')}</span>
        </div>
      )}
    </Shell>
  );
}

export function ManagedArchivedScreen() {
  const { t } = useTranslation();
  const ctx = getRuntimeContext();
  const supportUrl = ctx?.branding?.supportUrl || ctx?.platform?.consoleUrl;
  return (
    <Shell>
      <div className="w-16 h-16 bg-slate-200 dark:bg-slate-800 rounded-full flex items-center justify-center mx-auto">
        <Archive size={30} className="text-slate-500 dark:text-slate-400" />
      </div>
      <div>
        <h1 className="text-xl font-bold text-slate-900 dark:text-slate-50 mb-2">{t('managed.archived.title')}</h1>
        <p className="text-slate-500 dark:text-slate-400">{t('managed.archived.desc')}</p>
      </div>
      {supportUrl && (
        <a
          href={supportUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
        >
          <ExternalLink size={15} /> {t('managed.archived.supportCta')}
        </a>
      )}
    </Shell>
  );
}

export function ManagedBootErrorScreen({ detail, onRetry }: { detail?: string | null; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <Shell>
      <div className="w-16 h-16 bg-rose-100 dark:bg-rose-900/30 rounded-full flex items-center justify-center mx-auto">
        <AlertTriangle size={32} className="text-rose-600 dark:text-rose-400" />
      </div>
      <div>
        <h1 className="text-xl font-bold text-slate-900 dark:text-slate-50 mb-2">{t('managed.errors.bootTitle')}</h1>
        <p className="text-slate-500 dark:text-slate-400">{t('managed.errors.bootDesc')}</p>
      </div>
      {detail && (
        <details className="text-start rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3">
          <summary className="cursor-pointer text-xs font-medium text-slate-500 dark:text-slate-400">
            {t('common.errorDetails')}
          </summary>
          <pre className="mt-2 max-h-40 overflow-auto text-[11px] leading-relaxed text-slate-700 dark:text-slate-300 whitespace-pre-wrap break-words" dir="ltr">
            {detail}
          </pre>
        </details>
      )}
      <Button variant="primary" leftIcon={<RefreshCw size={16} />} onClick={onRetry}>
        {t('common.retry')}
      </Button>
    </Shell>
  );
}

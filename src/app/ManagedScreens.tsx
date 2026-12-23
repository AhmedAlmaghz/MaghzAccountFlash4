import React from 'react';
import { AlertTriangle, Archive, ExternalLink, Loader2, RefreshCw, Server } from 'lucide-react';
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

export function ManagedProvisioningScreen({ onRetry, retrying }: { onRetry?: () => void; retrying?: boolean }) {
  const { t } = useTranslation();
  return (
    <Shell>
      <div className="w-16 h-16 bg-indigo-100 dark:bg-indigo-900/30 rounded-full flex items-center justify-center mx-auto">
        <Server size={30} className="text-indigo-600 dark:text-indigo-400" />
      </div>
      <div>
        <h1 className="text-xl font-bold text-slate-900 dark:text-slate-50 mb-2">{t('managed.provisioning.title')}</h1>
        <p className="text-slate-500 dark:text-slate-400">{t('managed.provisioning.desc')}</p>
      </div>
      <div className="flex items-center justify-center gap-2 text-sm text-slate-500 dark:text-slate-400">
        <Loader2 size={16} className="animate-spin" />
        <span>{t('managed.provisioning.checking')}</span>
      </div>
      {onRetry && (
        <Button variant="secondary" leftIcon={<RefreshCw size={16} />} onClick={onRetry} isLoading={retrying}>
          {t('common.retry')}
        </Button>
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

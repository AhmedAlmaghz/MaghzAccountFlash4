import React from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Clock, CreditCard, Eye, Lock, Server } from 'lucide-react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { getRuntimeContext, isManaged } from '@/core/runtime/appMode';

/**
 * Managed hosting status banner (managed mode only).
 *
 * Reads the server-owned runtime context (never localStorage) and surfaces
 * the states the user must act on: trial days left, past-due warning,
 * read-only / suspended. Self-hosted and desktop render nothing.
 */
export const ManagedStatusBanner: React.FC = () => {
  const { t } = useTranslation();
  if (!isManaged()) return null;
  const ctx = getRuntimeContext();
  const tenant = ctx?.tenant;
  if (!tenant) return null;

  const status = tenant.status;
  const consoleUrl = ctx?.platform?.consoleUrl;
  const trialEndsAt = tenant.plan?.trialEndsAt ? new Date(tenant.plan.trialEndsAt) : null;
  const daysLeft = trialEndsAt && !Number.isNaN(trialEndsAt.getTime())
    ? Math.ceil((trialEndsAt.getTime() - Date.now()) / 86_400_000)
    : null;

  let tone: 'info' | 'warning' | 'danger' | null = null;
  let icon: React.ReactNode = null;
  let message = '';
  let cta = '';

  if (status === 'suspended') {
    tone = 'danger';
    icon = <Lock size={15} />;
    message = t('managed.banner.suspended');
    cta = t('managed.banner.upgradeCta');
  } else if (tenant.readOnly === true) {
    tone = 'warning';
    icon = <Eye size={15} />;
    message = t('managed.banner.readOnly');
    cta = t('managed.banner.upgradeCta');
  } else if (status === 'past_due') {
    tone = 'warning';
    icon = <CreditCard size={15} />;
    message = t('managed.banner.pastDue');
    cta = t('managed.banner.upgradeCta');
  } else if (status === 'trialing') {
    tone = 'info';
    icon = daysLeft !== null && daysLeft <= 3 ? <Clock size={15} /> : <Server size={15} />;
    message = daysLeft !== null
      ? t('managed.banner.trialDaysLeft', { days: Math.max(0, daysLeft) })
      : t('managed.banner.trial');
    cta = t('managed.banner.upgradeCta');
  }

  if (!tone) return null;

  const toneClasses =
    tone === 'danger'
      ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
      : tone === 'warning'
        ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
        : 'bg-sky-50 dark:bg-sky-950/40 border-sky-200 dark:border-sky-800 text-sky-800 dark:text-sky-200';

  return (
    <div
      role="status"
      className={`flex items-center justify-between gap-3 px-3 sm:px-4 py-2 border-b text-xs sm:text-sm ${toneClasses}`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <span className="shrink-0">{icon || <AlertTriangle size={15} />}</span>
        <span className="truncate">{message}</span>
      </div>
      <div className="flex items-center gap-3 shrink-0">
        <Link to="/settings/hosting" className="font-semibold underline underline-offset-2 hover:opacity-80">
          {t('managed.banner.hostingLink')}
        </Link>
        {consoleUrl && (
          <a
            href={consoleUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="hidden sm:inline-flex items-center gap-1 font-semibold underline underline-offset-2 hover:opacity-80"
          >
            {cta}
          </a>
        )}
      </div>
    </div>
  );
};

export default ManagedStatusBanner;

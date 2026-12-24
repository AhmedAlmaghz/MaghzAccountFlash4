import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/cairo/index.css';
import '@fontsource/ibm-plex-sans-arabic/index.css';
import '@fontsource/inter/index.css';
import './index.css';
import { AppRouter } from './app/router';
import { OnboardingWizard } from './app/onboarding';
import { ManagedArchivedScreen, ManagedBootErrorScreen, ManagedProvisioningScreen } from './app/ManagedScreens';
import { useAppStore } from './core/store';
import { useOnboardingStore } from './core/store/onboardingStore';
import { getDbAdapter } from './core/database/adapters';
import { initAuth, useAuthStore } from './modules/auth/store';
import { applyHandoffFromUrl } from './modules/auth/handoff';
import { AlertTriangle, HardDrive, RefreshCw } from 'lucide-react';
import { Button, ErrorBoundary } from './core/ui/components';
import { useTranslation } from './core/i18n/useTranslation';
import { setDbModeExplicit } from './core/database/adapters';
import { isEmptyDatabaseResult } from './app/emptyDb';
import { ensureRuntimeContext, isManaged, managedTenantStatus } from './core/runtime/appMode';
import { getRelayToken } from './core/database/relayClient';

// Direction/language are owned by the app store (imported above): the saved
// preference wins, otherwise the device language detected at first run (see
// detectDeviceLanguage). No hardcoded override here — it would stomp the
// user's choice on every boot.

// ─── Stale-deploy recovery ─────────────────────────────────────────────────
// After a NEW deploy, a browser holding the OLD index.html lazy-loads chunk
// names that no longer exist ("Failed to fetch dynamically imported module:
// .../assets/SomePage-<oldHash>.js"). Vite fires `vite:preloadError` for
// exactly this case. Recover ONCE by hard-reloading — the fresh index.html
// references the new hashed assets and the user keeps their session
// (localStorage/sessionStorage survive a reload).
let staleDeployReloaded = false;
window.addEventListener('vite:preloadError', (event) => {
  if (staleDeployReloaded) return; // reload already attempted — let it surface
  staleDeployReloaded = true;
  event.preventDefault();
  window.location.reload();
});

/* eslint-disable react-refresh/only-export-components */

// Initialize auth from localStorage
initAuth();

function DbErrorScreen({ onRetry, detail, managed }: { onRetry: () => void; detail?: string | null; managed?: boolean }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const copyDetail = () => {
    if (!detail) return;
    navigator.clipboard?.writeText(detail).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  };
  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4" dir="rtl">
      <div className="max-w-md w-full text-center space-y-6">
        <div className="w-16 h-16 bg-rose-100 dark:bg-rose-900/30 rounded-full flex items-center justify-center mx-auto">
          <AlertTriangle size={32} className="text-rose-600 dark:text-rose-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-50 mb-2">{t('common.dbError')}</h1>
          <p className="text-slate-500 dark:text-slate-400">
            {t('common.dbErrorDesc')}
          </p>
        </div>
        {detail && (
          <details className="text-start rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3">
            <summary className="cursor-pointer text-xs font-medium text-slate-500 dark:text-slate-400">
              {t('common.errorDetails')}
            </summary>
            <pre className="mt-2 max-h-40 overflow-auto text-[11px] leading-relaxed text-slate-700 dark:text-slate-300 whitespace-pre-wrap break-words" dir="ltr">
              {detail}
            </pre>
            <button
              onClick={copyDetail}
              className="mt-2 text-xs font-medium text-primary-600 dark:text-primary-400 hover:underline"
            >
              {copied ? t('ai.messageActions.copied') : t('ai.messageActions.copy')}
            </button>
          </details>
        )}
        <div className="flex flex-col gap-3 items-center">
          <Button variant="primary" leftIcon={<RefreshCw size={16} />} onClick={onRetry}>
            {t('common.retry')}
          </Button>
          {!managed && (
            <Button
              variant="secondary"
              leftIcon={<HardDrive size={16} />}
              onClick={() => {
                // Explicit: this is the user overriding auto-detection, so it
                // must pin the choice. Without the flag, auto-routing would
                // pull the app straight back to a reachable server on reload —
                // and this button exists precisely because that server failed.
                setDbModeExplicit('pglite');
                window.location.reload();
              }}
            >
              {t('common.usePglite')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Startup timing marks (perf diagnostics).
 * Zero behavior change: records how long each init phase takes so a slow
 * machine can be diagnosed with real numbers instead of guesses. Read them
 * in DevTools console as a single `[startup]` summary line.
 */
const startupT0 = typeof performance !== 'undefined' ? performance.now() : 0;
const startupMarks: Record<string, number> = {};
function markStartup(phase: string): void {
  if (typeof performance === 'undefined') return;
  startupMarks[phase] = Math.round(performance.now() - startupT0);
  if (phase === 'company-loaded' || phase === 'db-error') {
    const parts = Object.entries(startupMarks).map(([k, v]) => `${k}=${v}ms`).join(' ');
    console.info(`[startup] ${parts}`);
  }
}

function App() {
  const { t } = useTranslation();
  const setDbStatus = useAppStore((state) => state.setDbStatus);
  const activeCompanyId = useAppStore((state) => state.activeCompany?.id ?? null);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const completed = useOnboardingStore((state) => state.completed);
  const setCompleted = useOnboardingStore((state) => state.setCompleted);
  const [dbError, setDbError] = useState(false);
  const [dbErrorDetail, setDbErrorDetail] = useState<string | null>(null);
  const [dbReady, setDbReady] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  // Managed hosting boot gate: the server owns the mode. While the context
  // loads we show a neutral splash; a failed fetch is fail-closed (error
  // screen with retry) — never a silent fallback to the BYOD wizard.
  const [runtimePhase, setRuntimePhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [runtimeAttempt, setRuntimeAttempt] = useState(0);
  const [provisionRetrying, setProvisionRetrying] = useState(false);
  const [managedEmpty, setManagedEmpty] = useState(false);
  const [, setCtxTick] = useState(0);
  // Phase-29 boot probe: `completed` is a PERSISTED local flag — it can be
  // false while the database is already populated (seeded earlier via
  // another device/mode, localStorage cleared, partialize quirks). The old
  // gate trusted it blindly: wizard forever → user re-seeds → seed no-ops
  // (company exists) → still wizard. Probe the DB once; a populated DB
  // flips completed and lands on login.
  const [bootProbed, setBootProbed] = useState(completed);

  const managed = isManaged();
  const tenantStatus = managed ? managedTenantStatus() : 'active';
  // Managed tenants skip the onboarding wizard entirely: provisioning is
  // platform-owned, and a blank database here means provisioning has not
  // finished — never a local wizard.
  const effectiveCompleted =
    completed ||
    (managed && (tenantStatus === 'active' || tenantStatus === 'trialing' || tenantStatus === 'past_due' || tenantStatus === 'suspended'));

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await ensureRuntimeContext({ force: runtimeAttempt > 0 });
        if (cancelled) return;
        setRuntimeError(null);
        setRuntimePhase('ready');
      } catch (err) {
        if (cancelled) return;
        setRuntimeError(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
        setRuntimePhase('error');
      }
    })();
    return () => { cancelled = true; };
  }, [runtimeAttempt]);

  // Managed handoff SSO: the platform console redirects to
  // `/?handoff=<signed-token>`; exchange it for a relay session once the
  // runtime context is known (the token is stripped from the URL first and
  // is single-use, so the StrictMode double-run is harmless).
  useEffect(() => {
    if (runtimePhase !== 'ready') return;
    let cancelled = false;
    (async () => {
      try {
        const result = await applyHandoffFromUrl();
        if (!cancelled && result.applied && !result.success) {
          console.warn('[handoff] sign-in failed:', result.error);
        }
      } catch {
        /* never block boot on handoff */
      }
    })();
    return () => { cancelled = true; };
  }, [runtimePhase]);

  // Provisioning: poll the runtime context every 3s until the workspace is
  // ready (or archived). The context lives in module memory, so bump a tick
  // to re-render with the fresh status.
  useEffect(() => {
    if (!managed || tenantStatus !== 'provisioning') return;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        await ensureRuntimeContext({ force: true });
        if (!cancelled) setCtxTick((t) => t + 1);
      } catch {
        /* transient — keep polling */
      }
    }, 3000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [managed, tenantStatus]);

  const refreshRuntime = useCallback(async () => {
    setProvisionRetrying(true);
    try {
      await ensureRuntimeContext({ force: true });
      setCtxTick((t) => t + 1);
    } catch {
      /* status screen stays; user can retry again */
    } finally {
      setProvisionRetrying(false);
    }
  }, []);

  useEffect(() => {
    if (effectiveCompleted || bootProbed) return;
    if (managed) { setBootProbed(true); return; }
    let cancelled = false;
    (async () => {
      try {
        const adapter = await getDbAdapter();
        const probe = await adapter.hasCompany?.().catch(() => null);
        if (!cancelled && probe?.success && probe.exists === true) setCompleted(true);
      } catch { /* probe unavailable — wizard shows, as before */ }
      if (!cancelled) setBootProbed(true);
    })();
    return () => { cancelled = true; };
  }, [effectiveCompleted, bootProbed, setCompleted, managed]);

  useEffect(() => {
    if (!effectiveCompleted) return;

    let cancelled = false;

    async function initDb() {
      try {
        setDbStatus('connecting', false);
        setDbError(false);
        setDbErrorDetail(null);
        setManagedEmpty(false);

        const adapter = await getDbAdapter();
        markStartup('adapter-ready');
        const ping = await adapter.ping();
        markStartup('db-ping');

        if (cancelled) return;

        if (!ping.success) {
          setDbStatus('error', false);
          setDbError(true);
          // The real reason (migration name, lock, quota…) — never a bare screen.
          setDbErrorDetail(`ping failed: ${(ping as { message?: string; error?: string }).message || (ping as { error?: string }).error || 'unknown'}`);
          markStartup('db-error');
          return;
        }

        setDbStatus('postgresql', true);
        if (!cancelled) setDbReady(true);

        const { commitActiveCompany, mapCompanyRow } = await import('@/core/api/company');
        const companyResult = await adapter.getCompany();
        markStartup('company-loaded');
        if (companyResult.success && companyResult.data) {
          // Single mapping point: every company column lands in the store.
          commitActiveCompany(mapCompanyRow(companyResult.data as Record<string, unknown>));
          // Company loaded successfully
        } else if (isEmptyDatabaseResult(companyResult)) {
          if (isManaged()) {
            // Managed: a blank tenant database means provisioning has not
            // completed. NEVER open the local onboarding wizard here.
            //
            // Pre-login there is no relay session yet, so the relay refuses
            // tenant reads and the relay adapter reports "No company found"
            // for ANY failure — that is not an empty tenant. Only an
            // authenticated session seeing no company proves provisioning
            // is still incomplete; otherwise let the router show the login
            // screen (the post-login hydration loads the company).
            if (getRelayToken()) {
              if (!cancelled) setManagedEmpty(true);
            }
            return;
          }
          // Reachable but EMPTY database (fresh Neon/pg with schema, no rows)
          // while onboarding completed elsewhere (e.g. PGlite on another
          // device). Booting into the router with no company breaks every
          // page — re-run the wizard against THIS database instead, which
          // provisions company + admin on the active adapter.
          const { useOnboardingStore } = await import('./core/store/onboardingStore');
          if (!cancelled) useOnboardingStore.getState().reset();
          return;
        } else {
          console.error('[App] Could not load company');
        }
      } catch (err: unknown) {
        console.error('[App] DB init error:', err);
        if (!cancelled) {
          setDbStatus('error', false);
          setDbError(true);
          // The REAL error text — this is what turns "no database" from a
          // mystery into a diagnosable report (migration name, lock, quota).
          // Capability failures (web without a routable remote) are mapped to
          // Arabic guidance by stable code instead of the English prose.
          const code = (err as { code?: string; name?: string })?.code;
          const guidance =
            code === 'no-remote-connection' ? t('settings.database.connEmpty')
            : code === 'non-neon-on-web' ? t('settings.database.webTcpDesc')
            : code === 'invalid-remote-url' ? t('settings.database.connectionFailed')
            : code === 'managed-unavailable' ? t('managed.errors.dataUnavailable')
            : null;
          setDbErrorDetail(
            guidance
              ? `${guidance}${err instanceof Error && err.message ? ` (${err.message})` : ''}`
              : err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          );
          markStartup('db-error');
        }
      }
    }

    initDb();

    return () => { cancelled = true; };
  }, [effectiveCompleted, retryKey, setDbStatus, t]);

  // Post-login company hydration. The boot load above runs BEFORE the user
  // signs in: on desktop PostgreSQL the session-scoped company RPC answers
  // "Authentication required" for an anonymous boot, so `activeCompany`
  // stayed null after a fresh login until a manual reload — and pages that
  // derive their companyId from the store (backup/restore, history, POS…)
  // silently had nothing to work with. Load it the moment both the database
  // and the session are ready.
  useEffect(() => {
    if (!effectiveCompleted || !dbReady || !isAuthenticated || activeCompanyId) return;
    let cancelled = false;
    import('@/core/api/company')
      .then(({ refreshActiveCompany }) => refreshActiveCompany())
      .then((company) => {
        if (!cancelled && company) markStartup('company-loaded');
      })
      .catch(() => {
        /* transient (e.g. session still propagating) — next auth/db change retries */
      });
    return () => { cancelled = true; };
  }, [effectiveCompleted, dbReady, isAuthenticated, activeCompanyId]);

  if (runtimePhase === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950">
        <p className="text-sm text-zinc-500 dark:text-zinc-400">{t('loading')}</p>
      </div>
    );
  }

  if (runtimePhase === 'error') {
    return (
      <ManagedBootErrorScreen
        detail={runtimeError}
        onRetry={() => {
          setRuntimePhase('loading');
          setRuntimeAttempt((n) => n + 1);
        }}
      />
    );
  }

  // Managed hosting states that must never touch the database.
  if (managed && (tenantStatus === 'provisioning' || tenantStatus === 'failed')) {
    return <ManagedProvisioningScreen onRetry={() => void refreshRuntime()} retrying={provisionRetrying} />;
  }
  if (managed && tenantStatus === 'archived') {
    return <ManagedArchivedScreen />;
  }
  if (managed && managedEmpty) {
    return <ManagedProvisioningScreen onRetry={() => setRetryKey((k) => k + 1)} />;
  }

  if (!effectiveCompleted) {
    // While the boot probe runs, show a neutral splash — flashing the
    // wizard first then swapping would look like another reset loop.
    if (!bootProbed) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950">
          <p className="text-sm text-zinc-500 dark:text-zinc-400">{t('loading')}</p>
        </div>
      );
    }
    return <OnboardingWizard />;
  }

  if (dbError) {
    return <DbErrorScreen onRetry={() => setRetryKey(k => k + 1)} detail={dbErrorDetail} managed={managed} />;
  }

  return <AppRouter />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

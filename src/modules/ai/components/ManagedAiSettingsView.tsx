import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  Bot,
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  Save,
  Sparkles,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useAppStore } from '@/core/store';
import { aiApi } from '../api';
import { jevHealthCheck } from '../jev/jevClient';
import { getLastJevError } from '../jev/jevMetrics';
import { getRuntimeContext } from '@/core/runtime/appMode';
import type { AiPublicConfig } from '../types';
import { Button } from '@/core/ui/components/Button';
import { Card, CardTitle, CardDescription } from '@/core/ui/components/Card';
import { Select } from '@/core/ui/components/Select';
import { useToastStore } from '@/core/store/toastStore';

/**
 * Managed hosting: AI settings is a read-only plan view.
 *
 * Provider, base URL, API keys and fallback routes are platform-owned and
 * never reach the browser. The user sees the AI wallet (remaining credit,
 * reset date), picks a default model from the plan's allow-list, and can
 * check that the gateway answers for their tenant.
 */
export default function ManagedAiSettingsView() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const company = useAppStore((s) => s.activeCompany);
  const addToast = useToastStore((s) => s.addToast);

  const ctx = getRuntimeContext();
  const [config, setConfig] = useState<AiPublicConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [model, setModel] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [jevTesting, setJevTesting] = useState(false);
  const [jevResult, setJevResult] = useState<{ ok: boolean; message: string } | null>(null);

  const load = useCallback(async () => {
    if (!company?.id) { setLoading(false); return; }
    setLoading(true);
    try {
      const res = await aiApi.getConfig(company.id);
      if (res.success && res.data) {
        setConfig(res.data);
        setModel(res.data.model || res.data.allowedModels?.[0] || '');
      }
    } finally {
      setLoading(false);
    }
  }, [company?.id]);

  useEffect(() => { void load(); }, [load]);

  const allowed = config?.allowedModels?.length ? config.allowedModels : (ctx?.ai?.models ?? []);
  const usage = config?.usage ?? (ctx?.usage
    ? {
        usedUsd: Number(ctx.usage.aiUsedUsd ?? 0),
        allowanceUsd: Number(ctx.usage.aiAllowanceUsd ?? 0),
        periodEnd: ctx.usage.periodEnd ?? null,
      }
    : null);
  const usedUsd = usage?.usedUsd ?? 0;
  const allowanceUsd = usage?.allowanceUsd ?? 0;
  const remainingUsd = Math.max(0, allowanceUsd - usedUsd);
  const pct = allowanceUsd > 0 ? Math.min(100, Math.round((usedUsd / allowanceUsd) * 100)) : 0;
  const aiEnabled = ctx?.features?.ai !== false && config?.enabled !== false;
  const jevEnabled = ctx?.features?.jev === true && ctx?.features?.ai !== false;
  const consoleUrl = ctx?.platform?.consoleUrl;
  const periodEnd = usage?.periodEnd ? new Date(usage.periodEnd).toLocaleDateString() : null;

  const handleSave = async () => {
    if (!company?.id || !model) return;
    setSaving(true);
    try {
      const res = await aiApi.saveConfig({ companyId: company.id, model });
      if (res.success) {
        addToast('success', t('managed.ai.modelSaved'));
        await load();
      } else {
        addToast('error', res.error || t('managed.ai.saveFailed'));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (!company?.id) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await aiApi.testConnection({ companyId: company.id, model });
      setTestResult(res.success
        ? { ok: true, message: t('managed.ai.gatewayOk') }
        : { ok: false, message: res.error || t('managed.ai.gatewayFail') });
    } finally {
      setTesting(false);
    }
  };

  const handleJevTest = async () => {
    if (!company?.id) return;
    setJevTesting(true);
    setJevResult(null);
    try {
      const res = await jevHealthCheck(company.id);
      if (res.ok) {
        setJevResult({
          ok: true,
          message: t('managed.ai.jevOk', { model: res.model || 'jev', ms: res.latencyMs ?? 0 }),
        });
      } else {
        const lastError = getLastJevError()?.error;
        setJevResult({ ok: false, message: lastError || res.error || t('managed.ai.jevFail') });
      }
    } finally {
      setJevTesting(false);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => navigate('/settings')}
          className="p-2 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
          aria-label={t('back')}
        >
          <ArrowRight size={20} className="rtl:rotate-180" />
        </button>
        <div>
          <h2 className="text-xl font-bold text-zinc-900 dark:text-zinc-50 flex items-center gap-2">
            <Bot size={20} className="text-primary-600" />
            {t('managed.ai.title')}
          </h2>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-0.5">{t('managed.ai.subtitle')}</p>
        </div>
      </div>

      <Card>
        <CardTitle className="flex items-center gap-2">
          <Sparkles size={18} className="text-emerald-600" />
          {t('managed.ai.creditsTitle')}
        </CardTitle>
        <CardDescription className="mt-1">{t('managed.ai.creditsDesc')}</CardDescription>
        {loading ? (
          <p className="mt-4 flex items-center gap-2 text-sm text-zinc-500">
            <Loader2 size={15} className="animate-spin" /> {t('loading')}
          </p>
        ) : (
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
            {periodEnd && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {t('managed.ai.resetsAt', { date: periodEnd })}
              </p>
            )}
            {remainingUsd <= 0 && allowanceUsd > 0 && (
              <p className="text-xs font-medium text-rose-600 dark:text-rose-400">{t('managed.ai.exhausted')}</p>
            )}
          </div>
        )}
        {consoleUrl && (
          <div className="mt-4">
            <a
              href={consoleUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
            >
              <ExternalLink size={14} /> {t('managed.ai.upgrade')}
            </a>
          </div>
        )}
      </Card>

      <Card>
        <CardTitle>{t('managed.ai.modelTitle')}</CardTitle>
        <CardDescription className="mt-1">{t('managed.ai.modelDesc')}</CardDescription>
        {!aiEnabled ? (
          <p className="mt-4 text-sm text-amber-700 dark:text-amber-300">{t('managed.ai.disabledForPlan')}</p>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <Select value={model} onChange={setModel} className="min-w-[240px]" disabled={saving || allowed.length === 0}>
                {allowed.length === 0 && <option value="">{t('managed.ai.noModels')}</option>}
                {allowed.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </Select>
              <Button
                variant="primary"
                size="sm"
                onClick={() => void handleSave()}
                isLoading={saving}
                disabled={!model || model === config?.model}
                leftIcon={<Save size={14} />}
              >
                {t('save')}
              </Button>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('managed.ai.modelAllowList', { count: allowed.length })}</p>
          </div>
        )}
      </Card>

      <Card>
        <CardTitle className="flex items-center gap-2">
          <Wifi size={18} className="text-sky-600" />
          {t('managed.ai.gatewayTitle')}
        </CardTitle>
        <CardDescription className="mt-1">{t('managed.ai.gatewayDesc')}</CardDescription>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleTest()}
            isLoading={testing}
            leftIcon={<RefreshCw size={14} />}
          >
            {t('managed.ai.testGateway')}
          </Button>
          {testResult && (
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium ${testResult.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}
            >
              {testResult.ok ? <CheckCircle2 size={14} /> : <WifiOff size={14} />}
              {testResult.message}
            </span>
          )}
        </div>
      </Card>

      {jevEnabled && (
        <Card>
          <CardTitle className="flex items-center gap-2">
            <Sparkles size={18} className="text-violet-600" />
            {t('managed.ai.jevTitle')}
          </CardTitle>
          <CardDescription className="mt-1">{t('managed.ai.jevDesc')}</CardDescription>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleJevTest()}
              isLoading={jevTesting}
              leftIcon={<RefreshCw size={14} />}
            >
              {t('managed.ai.jevTest')}
            </Button>
            {jevResult && (
              <span
                className={`inline-flex items-center gap-1.5 text-xs font-medium ${jevResult.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}
              >
                {jevResult.ok ? <CheckCircle2 size={14} /> : <WifiOff size={14} />}
                {jevResult.message}
              </span>
            )}
          </div>
        </Card>
      )}
    </div>
  );
}

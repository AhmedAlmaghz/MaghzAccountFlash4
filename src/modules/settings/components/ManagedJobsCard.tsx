import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ListChecks,
  Loader2,
  Play,
  RefreshCw,
  X,
  XCircle,
} from 'lucide-react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useToastStore } from '@/core/store/toastStore';
import { cn } from '@/core/utils';
import { getRuntimeContext, isManaged } from '@/core/runtime/appMode';
import {
  getJobStatus,
  isTerminalJobStatus,
  submitJob,
  type JobKind,
  type JobRecord,
} from '@/core/runtime/jobsClient';
import { Button, Card, CardDescription, CardTitle } from '@/core/ui/components';
import { Input } from '@/core/ui/components/Input';
import { Select } from '@/core/ui/components/Select';

/**
 * Managed background jobs card (Phase D).
 *
 * Lets the user queue long-running work on the managed platform (AI batch,
 * bulk Excel import, report export) and tracks its status to completion.
 * Only rendered when the plan enables `features.sandboxJobs`; all network
 * calls go through `jobsClient` — the browser never talks to the platform
 * directly, and the relay session JWT is attached by the client.
 */

export const JOBS_POLL_MS = 3000;
export const JOBS_STORAGE_KEY = 'maghz.managed.jobs.v1';
const MAX_TRACKED_JOBS = 20;
const JOB_KINDS: JobKind[] = ['ai-batch', 'excel-import', 'report-export'];
const MAX_EST_MINUTES = 240;

interface TrackedJob {
  id: string;
  kind: string;
  estMinutes?: number;
  submittedAt: number;
  status: string;
  job?: JobRecord;
  error?: string;
}

export interface ManagedJobsCardProps {
  /** Poll interval for active jobs (defaults to 3s). */
  pollMs?: number;
  className?: string;
}

function normalizeStatus(status: unknown): string {
  return String(status || 'queued').toLowerCase();
}

function statusLabelKey(status: string): string {
  if (status === 'cancelled') return 'managed.jobs.status.canceled';
  return `managed.jobs.status.${status}`;
}

function statusTone(status: string): string {
  switch (status) {
    case 'completed':
      return 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300';
    case 'failed':
    case 'error':
      return 'bg-rose-50 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300';
    case 'running':
      return 'bg-sky-50 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300';
    case 'canceled':
    case 'cancelled':
      return 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300';
    default:
      return 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300';
  }
}

function formatResult(result: unknown): string {
  try {
    const text = typeof result === 'string' ? result : JSON.stringify(result);
    if (!text) return '';
    return text.length > 240 ? `${text.slice(0, 240)}…` : text;
  } catch {
    return '';
  }
}

function loadTracked(): TrackedJob[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(JOBS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((j): j is TrackedJob => Boolean(j && typeof j === 'object' && typeof j.id === 'string'))
      .slice(0, MAX_TRACKED_JOBS);
  } catch {
    return [];
  }
}

function saveTracked(jobs: TrackedJob[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(jobs.slice(0, MAX_TRACKED_JOBS)));
  } catch {
    /* storage unavailable — tracking stays in memory for this session */
  }
}

function toTracked(job: JobRecord, base: TrackedJob): TrackedJob {
  return {
    ...base,
    job,
    status: normalizeStatus(job.status),
    error: undefined,
  };
}

export const ManagedJobsCard: React.FC<ManagedJobsCardProps> = ({ pollMs = JOBS_POLL_MS, className }) => {
  const { t, language } = useTranslation();
  const addToast = useToastStore((s) => s.addToast);

  const ctx = getRuntimeContext();
  const maxMinutes = Number(ctx?.limits?.sandboxMinutes) || 0;

  const [jobs, setJobs] = useState<TrackedJob[]>(() => loadTracked());
  const jobsRef = useRef<TrackedJob[]>(jobs);
  useEffect(() => {
    jobsRef.current = jobs;
    saveTracked(jobs);
  }, [jobs]);

  const [kind, setKind] = useState<JobKind>('ai-batch');
  const [estMinutes, setEstMinutes] = useState('1');
  const [payloadText, setPayloadText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const inFlightRef = useRef(false);

  const refreshJob = useCallback(async (id: string) => {
    const res = await getJobStatus(id);
    setJobs((prev) =>
      prev.map((j) => {
        if (j.id !== id) return j;
        if (res.success && res.job) return toTracked(res.job, j);
        const message = res.error || res.code || 'job status failed';
        if (res.code === 'unknown-job') {
          return { ...j, status: 'failed', error: message };
        }
        return { ...j, error: message };
      }),
    );
  }, []);

  const refreshAll = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setRefreshing(true);
    try {
      for (const j of [...jobsRef.current]) {
        await refreshJob(j.id);
      }
    } finally {
      inFlightRef.current = false;
      setRefreshing(false);
    }
  }, [refreshJob]);

  // Poll every non-terminal job while at least one is active.
  const activeKey = useMemo(
    () => jobs.filter((j) => !isTerminalJobStatus(j.status)).map((j) => j.id).join(','),
    [jobs],
  );
  useEffect(() => {
    if (!activeKey) return;
    const ids = activeKey.split(',').filter(Boolean);
    let cancelled = false;
    const timer = setInterval(() => {
      if (cancelled || inFlightRef.current) return;
      inFlightRef.current = true;
      void (async () => {
        try {
          for (const id of ids) {
            if (cancelled) return;
            await refreshJob(id);
          }
        } finally {
          inFlightRef.current = false;
        }
      })();
    }, Math.max(50, pollMs));
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeKey, pollMs, refreshJob]);

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    const minutes = estMinutes.trim() === '' ? 1 : Number(estMinutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_EST_MINUTES) {
      addToast('error', t('managed.jobs.estInvalid', { max: MAX_EST_MINUTES }));
      return;
    }
    let payload: Record<string, unknown> | undefined;
    if (payloadText.trim()) {
      try {
        const parsed: unknown = JSON.parse(payloadText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          addToast('error', t('managed.jobs.payloadInvalid'));
          return;
        }
        payload = parsed as Record<string, unknown>;
      } catch {
        addToast('error', t('managed.jobs.payloadInvalid'));
        return;
      }
    }
    setSubmitting(true);
    try {
      const res = await submitJob({ kind, payload, estMinutes: Math.ceil(minutes) });
      if (res.success && res.jobId) {
        const entry: TrackedJob = {
          id: res.jobId,
          kind,
          estMinutes: Math.ceil(minutes),
          submittedAt: Date.now(),
          status: normalizeStatus(res.status),
        };
        setJobs((prev) => [entry, ...prev.filter((j) => j.id !== entry.id)].slice(0, MAX_TRACKED_JOBS));
        addToast('success', t('managed.jobs.submitted', { id: res.jobId }));
        setPayloadText('');
        void refreshJob(res.jobId);
        return;
      }
      if (res.code === 'sandbox-disabled' || res.code === 'not-managed') {
        addToast('error', res.error || t('managed.jobs.disabled'));
        return;
      }
      addToast('error', res.error || t('managed.jobs.submitFailed'));
    } finally {
      setSubmitting(false);
    }
  }, [kind, estMinutes, payloadText, addToast, t, refreshJob]);

  const removeJob = useCallback((id: string) => {
    setJobs((prev) => prev.filter((j) => j.id !== id));
  }, []);

  const clearFinished = useCallback(() => {
    setJobs((prev) => prev.filter((j) => !isTerminalJobStatus(j.status)));
  }, []);

  const hasFinished = useMemo(() => jobs.some((j) => isTerminalJobStatus(j.status)), [jobs]);
  const timeLabel = useCallback((ts: number) => {
    try {
      return new Date(ts).toLocaleTimeString(language === 'ar' ? 'ar-YE' : 'en-US', {
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }, [language]);

  if (!isManaged() || ctx?.features?.sandboxJobs !== true) return null;

  return (
    <Card className={cn(className)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle className="flex items-center gap-2">
            <ListChecks size={18} className="text-amber-600" />
            {t('managed.jobs.title')}
          </CardTitle>
          <CardDescription className="mt-1">{t('managed.jobs.desc')}</CardDescription>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => void refreshAll()}
          isLoading={refreshing}
          leftIcon={<RefreshCw size={14} />}
        >
          {t('managed.jobs.refresh')}
        </Button>
      </div>

      <form className="mt-5 space-y-3" noValidate onSubmit={(e) => void handleSubmit(e)}>
        <div className="grid gap-3 sm:grid-cols-12">
          <div className="sm:col-span-5">
            <label
              htmlFor="managed-job-kind"
              className="mb-1.5 block text-xs font-semibold text-zinc-500 dark:text-zinc-400"
            >
              {t('managed.jobs.kindLabel')}
            </label>
            <Select
              value={kind}
              onChange={(v) => setKind(v as JobKind)}
              disabled={submitting}
              className="w-full [&>select]:w-full"
            >
              {JOB_KINDS.map((k) => (
                <option key={k} value={k}>
                  {t(`managed.jobs.kind.${k}`)}
                </option>
              ))}
            </Select>
          </div>
          <div className="sm:col-span-3">
            <Input
              id="managed-job-est"
              label={t('managed.jobs.estLabel')}
              type="number"
              min={1}
              max={MAX_EST_MINUTES}
              value={estMinutes}
              onChange={(e) => setEstMinutes(e.target.value)}
              disabled={submitting}
              size="sm"
            />
          </div>
          <div className="sm:col-span-4 flex items-end">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              isLoading={submitting}
              leftIcon={<Play size={14} />}
              className="w-full sm:w-auto"
            >
              {t('managed.jobs.submit')}
            </Button>
          </div>
        </div>
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label
              htmlFor="managed-job-payload"
              className="block text-xs font-semibold text-zinc-500 dark:text-zinc-400"
            >
              {t('managed.jobs.payloadLabel')}
            </label>
            <button
              type="button"
              onClick={() => {
                const example =
                  kind === 'report-export'
                    ? { dataset: 'products', format: 'csv' }
                    : kind === 'excel-import'
                      ? { entity: 'products', dryRun: true, rows: [{ code: 'P1', name_ar: 'صنف تجريبي', sale_price: 100 }] }
                      : { items: [{ id: '1', prompt: 'لخّص أهم مؤشرات المبيعات' }] };
                setPayloadText(JSON.stringify(example, null, 2));
              }}
              className="text-xs font-medium text-primary-600 hover:underline dark:text-primary-400"
            >
              {t('managed.jobs.insertExample')}
            </button>
          </div>
          <textarea
            id="managed-job-payload"
            value={payloadText}
            onChange={(e) => setPayloadText(e.target.value)}
            disabled={submitting}
            rows={2}
            dir="ltr"
            placeholder={kind === 'report-export' ? '{"dataset": "products", "format": "csv"}' : '{"rows": [...]}'}
            className="w-full rounded-xl border border-zinc-200 bg-white px-3.5 py-2 font-mono text-xs text-zinc-900 outline-none transition-all focus:border-primary-500 focus:ring-2 focus:ring-primary-500/20 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50"
          />
        </div>
        {maxMinutes > 0 && (
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {t('managed.jobs.estimateNote', { minutes: maxMinutes })}
          </p>
        )}
      </form>

      {jobs.length === 0 ? (
        <p className="mt-5 rounded-xl border border-dashed border-zinc-200 p-4 text-center text-xs text-zinc-500 dark:border-zinc-700 dark:text-zinc-400">
          {t('managed.jobs.empty')}
        </p>
      ) : (
        <div className="mt-5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
              {t('managed.jobs.listTitle', { count: jobs.length })}
            </span>
            {hasFinished && (
              <button
                type="button"
                onClick={clearFinished}
                className="text-xs font-medium text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              >
                {t('managed.jobs.clearFinished')}
              </button>
            )}
          </div>
          <ul className="space-y-2">
            {jobs.map((j) => {
              const status = normalizeStatus(j.status);
              const terminal = isTerminalJobStatus(status);
              const resultText = j.job?.result !== undefined && j.job?.result !== null
                ? formatResult(j.job.result)
                : '';
              const jobError = j.job?.error || j.error;
              return (
                <li
                  key={j.id}
                  className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800"
                  data-testid="managed-job-row"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
                        statusTone(status),
                      )}
                    >
                      {status === 'running' && <Loader2 size={12} className="animate-spin" />}
                      {status === 'completed' && <CheckCircle2 size={12} />}
                      {(status === 'failed' || status === 'error') && <XCircle size={12} />}
                      {t(statusLabelKey(status), { default: status })}
                    </span>
                    <span className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">
                      {t(`managed.jobs.kind.${j.kind}`, { default: j.kind })}
                    </span>
                    <span className="font-mono text-[11px] text-zinc-400 dark:text-zinc-500" dir="ltr">
                      {j.id}
                    </span>
                    <span className="ms-auto text-[11px] text-zinc-400 dark:text-zinc-500" dir="ltr">
                      {timeLabel(j.job?.createdAt ?? j.submittedAt)}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeJob(j.id)}
                      aria-label={t('managed.jobs.remove')}
                      title={t('managed.jobs.remove')}
                      className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  {resultText && (
                    <p className="mt-2 break-all text-xs text-zinc-600 dark:text-zinc-300">
                      <span className="font-semibold">{t('managed.jobs.result')}:</span>{' '}
                      <code className="font-mono" dir="ltr">{resultText}</code>
                    </p>
                  )}
                  {jobError && (
                    <p className="mt-2 flex items-center gap-1.5 text-xs text-rose-600 dark:text-rose-400">
                      <AlertTriangle size={13} /> {jobError}
                    </p>
                  )}
                  {terminal && status === 'completed' && !resultText && (
                    <p className="mt-1 text-[11px] text-zinc-400 dark:text-zinc-500">
                      {t('managed.jobs.finishedNoResult')}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Card>
  );
};

export default ManagedJobsCard;

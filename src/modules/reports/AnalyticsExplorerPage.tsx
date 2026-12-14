import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileSpreadsheet, FileDown, Play, Plus, Save, Trash2, Filter, RotateCcw } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Card, Button, PageHeader, Table } from '@/core/ui/components';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import type { Permission } from '@/modules/auth/types';
import { getDbAdapter } from '@/core/database/adapters';
import {
  ANALYTICS_CATALOG, ANALYTICS_DOMAIN_LABELS, discoverViewColumns,
  executeAnalyticsQuery, listSavedQueries, createSavedQuery, deleteSavedQuery, touchSavedQuery,
  type AnalyticsQuerySpec, type AnalyticsResult, type CatalogColumn, type FilterOp,
} from '@/core/analytics';
import {
  exportReportExcel, exportReportPdf, useReportBranding, type ReportColumnDef, type ReportSpec,
} from '@/core/reports';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useFormatters } from '@/core/utils/useFormatters';
import { usePermission } from '@/modules/auth/hooks/usePermission';
import { cn } from '@/core/utils';

interface FilterRow { column: string; op: FilterOp; value: string; from: string; to: string }
interface MeasureRow { column: string; agg: 'sum' | 'avg' | 'count' | 'min' | 'max' }

const OPS: Array<{ op: FilterOp; label: string }> = [
  { op: 'eq', label: '=' }, { op: 'neq', label: '≠' }, { op: 'gt', label: '>' }, { op: 'gte', label: '≥' },
  { op: 'lt', label: '<' }, { op: 'lte', label: '≤' },
  { op: 'contains', label: 'contains' }, { op: 'between', label: 'between' }, { op: 'in', label: 'in' },
  { op: 'isNull', label: 'is null' }, { op: 'isNotNull', label: 'is not null' },
];

const MONEY_HINT = /amount|total|value|revenue|price|balance|debit|credit|vat|paid|outstanding|cost|salary|gross|profit|expense|income/i;

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function shiftDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const AnalyticsExplorerPage: React.FC = () => {
  const { t } = useTranslation();
  const canView = usePermission('reports.view');
  const canExport = usePermission('reports.export');
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const user = useAuthStore((s) => s.user);
  const userId = user?.id ?? '';
  const canAudit = hasPermission('settings.audit_log' as Permission) || hasPermission('settings.edit' as Permission);
  const activeCompany = useAppStore((s) => s.activeCompany);
  const companyId = activeCompany?.id ?? '';
  const branding = useReportBranding();
  const direction = useAppStore((s) => s.language) === 'en' ? 'ltr' : 'rtl';
  const lang = useAppStore((s) => s.language);
  const { formatCurrency } = useFormatters(companyId);

  const visibleViews = useMemo(
    () => ANALYTICS_CATALOG.filter((v) => hasPermission(v.permission as Permission)),
    [hasPermission],
  );

  const [viewName, setViewName] = useState<string>(visibleViews[0]?.name ?? '');
  const entry = useMemo(() => visibleViews.find((v) => v.name === viewName), [visibleViews, viewName]);
  const [cols, setCols] = useState<CatalogColumn[]>([]);
  const [colsLoading, setColsLoading] = useState(false);
  const [viewSearch, setViewSearch] = useState('');
  const [colSearch, setColSearch] = useState('');
  const [selectedCols, setSelectedCols] = useState<string[]>([]);
  const [groupBy, setGroupBy] = useState<string[]>([]);
  const [measures, setMeasures] = useState<MeasureRow[]>([]);
  const [agg, setAgg] = useState<MeasureRow['agg']>('sum');
  const [filters, setFilters] = useState<FilterRow[]>([]);
  const [preset, setPreset] = useState('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [includeCancelled, setIncludeCancelled] = useState(false);
  const [result, setResult] = useState<AnalyticsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [chartType, setChartType] = useState<'none' | 'bar' | 'line'>('bar');
  const [saved, setSaved] = useState<Awaited<ReturnType<typeof listSavedQueries>>>([]);
  const [saveName, setSaveName] = useState('');
  const [saveShared, setSaveShared] = useState(false);
  const [saveFav, setSaveFav] = useState(false);
  const [showSave, setShowSave] = useState(false);

  const colLabel = useCallback((c: CatalogColumn) => (lang === 'en' ? c.labelEn : c.labelAr), [lang]);
  const colByName = useMemo(() => new Map(cols.map((c) => [c.name, c])), [cols]);
  const filteredViews = useMemo(() => {
    const q = viewSearch.trim().toLowerCase();
    if (!q) return visibleViews;
    return visibleViews.filter((v) => v.name.includes(q) || v.labelAr.includes(q) || v.labelEn.toLowerCase().includes(q));
  }, [visibleViews, viewSearch]);

  const pendingSpecRef = useRef<AnalyticsQuerySpec | null>(null);

  const applySpecSelections = useCallback((spec: AnalyticsQuerySpec) => {
    setSelectedCols(spec.columns ?? []);
    setGroupBy(spec.groupBy ?? []);
    setMeasures((spec.measures ?? []).map((m) => ({ column: m.column, agg: m.agg })));
    setFilters((spec.filters ?? []).map((f) => ({
      column: f.column, op: f.op,
      value: f.op === 'in' && Array.isArray(f.value) ? f.value.join(',') : f.op === 'between' ? '' : String(f.value ?? ''),
      from: f.op === 'between' && Array.isArray(f.value) ? String(f.value[0] ?? '') : '',
      to: f.op === 'between' && Array.isArray(f.value) ? String(f.value[1] ?? '') : '',
    })));
    setIncludeDeleted(canAudit ? Boolean(spec.includeDeleted) : false);
    setIncludeCancelled(Boolean(spec.includeCancelled));
    setDateFrom(spec.dateFrom ?? ''); setDateTo(spec.dateTo ?? '');
  }, [canAudit]);

  // ── load columns when view/company changes ────────────────────────────────
  useEffect(() => {
    if (!viewName || !companyId) return;
    let cancelled = false;
    (async () => {
      setColsLoading(true);
      try {
        const adapter = await getDbAdapter();
        const discovered = await discoverViewColumns(adapter, viewName);
        if (cancelled) return;
        setCols(discovered);
        const pending = pendingSpecRef.current;
        if (pending && pending.view === viewName) {
          pendingSpecRef.current = null;
          applySpecSelections(pending);
          setResult(null); setPage(1); setError(null);
          const res = await executeAnalyticsQuery(adapter, { ...pending, page: 1, includeDeleted: canAudit ? pending.includeDeleted : false }, companyId, discovered);
          if (!cancelled) { setResult(res); setPage(res.page); }
        } else {
          const defaults = discovered.filter((c) => c.kind !== 'id').slice(0, 10).map((c) => c.name);
          setSelectedCols(defaults.length ? defaults : discovered.slice(0, 5).map((c) => c.name));
          setGroupBy([]); setMeasures([]); setFilters([]); setResult(null); setPage(1); setError(null);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setColsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [viewName, companyId, applySpecSelections, canAudit]);

  const loadSavedList = useCallback(async () => {
    if (!companyId || !userId) return;
    try { setSaved(await listSavedQueries(companyId, userId)); } catch { setSaved([]); }
  }, [companyId, userId]);
  useEffect(() => { void loadSavedList(); }, [loadSavedList]);

  const applyPreset = (key: string) => {
    setPreset(key);
    const today = todayIso();
    if (key === 'all') { setDateFrom(''); setDateTo(''); }
    else if (key === 'today') { setDateFrom(today); setDateTo(today); }
    else if (key === 'month') { setDateFrom(`${today.slice(0, 8)}01`); setDateTo(today); }
    else if (key === '30') { setDateFrom(shiftDays(today, -29)); setDateTo(today); }
    else if (key === '90') { setDateFrom(shiftDays(today, -89)); setDateTo(today); }
    else if (key === 'year') { setDateFrom(`${today.slice(0, 4)}-01-01`); setDateTo(today); }
  };

  const buildSpec = useCallback((pageOverride?: number): AnalyticsQuerySpec => {
    const specFilters = filters.filter((f) => f.column).map((f) => {
      const col = colByName.get(f.column);
      if (f.op === 'isNull' || f.op === 'isNotNull') return { column: f.column, op: f.op };
      if (f.op === 'between') return { column: f.column, op: f.op, value: [f.from, f.to] };
      if (f.op === 'in') {
        const raw = f.value.split(',').map((s) => s.trim()).filter(Boolean);
        return { column: f.column, op: f.op, value: col?.type === 'number' ? raw.map(Number) : raw };
      }
      return { column: f.column, op: f.op, value: col?.type === 'number' ? Number(f.value) : f.value };
    });
    const isAgg = groupBy.length > 0 || measures.length > 0;
    return {
      view: viewName,
      columns: isAgg ? undefined : selectedCols,
      groupBy: groupBy.length ? groupBy : undefined,
      measures: measures.length ? measures : undefined,
      filters: specFilters.length ? specFilters : undefined,
      dateFrom: entry?.dateColumn ? (dateFrom || null) : null,
      dateTo: entry?.dateColumn ? (dateTo || null) : null,
      includeDeleted: canAudit ? includeDeleted : false,
      includeCancelled: includeCancelled,
      page: pageOverride ?? page,
      pageSize,
    };
  }, [viewName, selectedCols, groupBy, measures, filters, colByName, entry, dateFrom, dateTo, canAudit, includeDeleted, includeCancelled, page, pageSize]);

  const run = useCallback(async (specOverride?: AnalyticsQuerySpec) => {
    if (!companyId || !viewName) return;
    setLoading(true); setError(null);
    try {
      const adapter = await getDbAdapter();
      const rawSpec = specOverride ?? buildSpec(1);
      const spec = canAudit ? rawSpec : { ...rawSpec, includeDeleted: false };
      const available = spec.view === viewName ? cols : undefined;
      let useCols = available;
      if (!useCols || useCols.length === 0) useCols = await discoverViewColumns(adapter, spec.view);
      const res = await executeAnalyticsQuery(adapter, spec, companyId, useCols);
      setResult(res);
      setPage(res.page);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [companyId, viewName, cols, buildSpec, canAudit]);

  const toggleIn = (list: string[], setList: (v: string[]) => void, name: string) =>
    setList(list.includes(name) ? list.filter((x) => x !== name) : [...list, name]);

  const handleSave = async () => {
    if (!saveName.trim() || !companyId || !userId) return;
    setError(null);
    try {
      await createSavedQuery(companyId, userId, {
        name: saveName.trim(), spec: buildSpec(1), isShared: saveShared, isFavorite: saveFav,
      });
      setSaveName(''); setShowSave(false);
      await loadSavedList();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleLoadSaved = async (item: Awaited<ReturnType<typeof listSavedQueries>>[number]) => {
    const spec = item.spec;
    try { await touchSavedQuery(companyId, userId, item.id); await loadSavedList(); } catch { /* run still proceeds */ }
    if (spec.view === viewName) {
      applySpecSelections(spec);
      void run({ ...spec, page: 1, pageSize });
    } else {
      // Discovery effect applies the pending spec (and runs it) once columns load.
      pendingSpecRef.current = { ...spec, page: 1, pageSize };
      setViewName(spec.view);
    }
  };

  const handleDeleteSaved = async (id: string) => {
    try { await deleteSavedQuery(companyId, userId, id); await loadSavedList(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  const buildReportSpec = useCallback((): ReportSpec | null => {
    if (!result) return null;
    const columns: ReportColumnDef[] = result.outputColumns.map((name) => {
      const col = colByName.get(name);
      return {
        key: name,
        header: col ? colLabel(col) : name,
        ...(col?.type === 'number' ? { format: 'money' as const } : col?.type === 'date' ? { format: 'date' as const } : {}),
        align: col?.type === 'number' ? 'end' as const : undefined,
      };
    });
    return {
      branding,
      columns,
      rows: result.rows,
      totals: Object.keys(result.totals).length ? {
        label: t('common.total', { default: 'الإجمالي' }),
        values: result.totals,
      } : undefined,
      meta: {
        title: entry ? (lang === 'en' ? entry.labelEn : entry.labelAr) : result.view,
        subtitle: activeCompany?.name,
        direction,
        periodLabel: dateFrom || dateTo ? `${dateFrom || '—'} ← ${dateTo || '—'}` : undefined,
      },
      filename: `analytics_${result.view}`,
    };
  }, [result, colByName, colLabel, branding, t, entry, lang, activeCompany?.name, direction, dateFrom, dateTo]);

  const tableColumns = useMemo(() => (result?.outputColumns ?? []).map((name, i) => {
    const col = colByName.get(name);
    const isMoney = col?.type === 'number' && MONEY_HINT.test(name);
    return {
      key: name,
      header: col ? colLabel(col) : name,
      align: col?.type === 'number' ? 'right' as const : 'left' as const,
      mobile: (i === 0 ? 'title' : i === 1 ? 'subtitle' : 'hidden') as 'title' | 'subtitle' | 'hidden',
      render: (row: Record<string, unknown>) => {
        const v = row[name];
        if (v === null || v === undefined) return '—';
        if (typeof v === 'number' || (typeof v === 'string' && col?.type === 'number' && !Number.isNaN(Number(v)))) {
          const num = Number(v);
          return isMoney ? formatCurrency(num) : num.toLocaleString(lang === 'ar' ? 'ar-EG' : 'en-US');
        }
        if (typeof v === 'boolean') return v ? '✓' : '—';
        const s = String(v);
        return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
      },
    };
  }), [result, colByName, colLabel, formatCurrency, lang]);

  const chartData = useMemo(() => {
    if (!result || groupBy.length !== 1 || measures.length === 0) return [];
    const g = groupBy[0]; const m = measures[0].column;
    return result.rows.slice(0, 50).map((r) => ({ name: String(r[g] ?? '—'), value: Number(r[m]) || 0 }));
  }, [result, groupBy, measures]);

  const supportsDeleted = !!colByName.get('is_deleted');
  const supportsCancelled = !!colByName.get('is_cancelled');
  const showToggles = entry && !entry.operational && (supportsDeleted || supportsCancelled);
  const shownCols = useMemo(() => {
    const q = colSearch.trim().toLowerCase();
    if (!q) return cols;
    return cols.filter((c) => c.name.includes(q) || c.labelAr.includes(q) || c.labelEn.toLowerCase().includes(q));
  }, [cols, colSearch]);

  if (!canView) return <EmptyState title={t('reports.noPermission', { default: 'لا تملك صلاحية عرض التقارير' })} />;
  if (visibleViews.length === 0) return <EmptyState title={t('reports.analytics.title')} description={t('reports.noPermission', { default: 'لا توجد مناظر متاحة لصلاحياتك' })} />;

  const totalPages = result ? Math.max(1, Math.ceil(result.totalCount / result.pageSize)) : 1;

  return (
    <div className="space-y-4" dir={direction}>
      <PageHeader
        title={t('reports.analytics.title')}
        subtitle={t('reports.analytics.subtitle')}
        actions={result && canExport ? (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" leftIcon={<FileSpreadsheet size={16} />} onClick={() => { const s = buildReportSpec(); if (s) void exportReportExcel(s); }}>
              {t('common.excel', { default: 'Excel' })}
            </Button>
            <Button size="sm" variant="outline" leftIcon={<FileDown size={16} />} onClick={() => { const s = buildReportSpec(); if (s) void exportReportPdf(s); }}>
              {t('common.pdf', { default: 'PDF' })}
            </Button>
          </div>
        ) : undefined}
      />

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">{error}</div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-[340px_1fr] gap-4 items-start">
        {/* ── Left: view + saved ── */}
        <div className="space-y-4">
          <Card className="p-4 space-y-3">
            <label className="block text-sm font-semibold">{t('reports.analytics.selectView')}</label>
            <input value={viewSearch} onChange={(e) => setViewSearch(e.target.value)} placeholder={t('reports.analytics.searchViews')} className="form-control w-full" />
            <select value={viewName} onChange={(e) => setViewName(e.target.value)} className="form-control w-full" size={8}>
              {Object.entries(ANALYTICS_DOMAIN_LABELS).map(([domain, labels]) => {
                const items = filteredViews.filter((v) => v.domain === domain);
                if (!items.length) return null;
                return (
                  <optgroup key={domain} label={lang === 'en' ? labels.en : labels.ar}>
                    {items.map((v) => <option key={v.name} value={v.name}>{lang === 'en' ? v.labelEn : v.labelAr}</option>)}
                  </optgroup>
                );
              })}
            </select>
            {entry && <p className="text-xs text-zinc-500 leading-relaxed">{lang === 'en' ? entry.labelEn : entry.labelAr} — {entry.descriptionAr}</p>}
            {entry?.operational && <p className="text-xs font-semibold text-amber-600">{t('reports.analytics.operationalNote')}</p>}
          </Card>

          <Card className="p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold">{t('reports.analytics.savedTitle')}</span>
              <Button size="sm" variant="outline" leftIcon={<Save size={14} />} onClick={() => setShowSave((v) => !v)}>{t('reports.analytics.saveQuery')}</Button>
            </div>
            {showSave && (
              <div className="space-y-2 border-t pt-2">
                <input value={saveName} onChange={(e) => setSaveName(e.target.value)} placeholder={t('reports.analytics.queryName')} className="form-control w-full" />
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={saveShared} onChange={(e) => setSaveShared(e.target.checked)} />{t('reports.analytics.shareWithCompany')}</label>
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={saveFav} onChange={(e) => setSaveFav(e.target.checked)} />{t('reports.analytics.favorite')}</label>
                <Button size="sm" variant="primary" onClick={() => void handleSave()} disabled={!saveName.trim()}>{t('reports.analytics.save')}</Button>
              </div>
            )}
            {saved.length === 0 ? (
              <p className="text-xs text-zinc-400">{t('reports.analytics.noSaved')}</p>
            ) : saved.map((s) => (
              <div key={s.id} className="flex items-center gap-1 text-sm border rounded-lg px-2 py-1.5">
                <button type="button" className="flex-1 text-start truncate" onClick={() => void handleLoadSaved(s)} title={s.name}>
                  {s.isFavorite ? '★ ' : ''}{s.name}{s.isShared && s.ownerUserId !== userId ? ` (${s.ownerName ?? ''})` : ''}
                </button>
                {s.ownerUserId === userId && (
                  <button type="button" aria-label={t('reports.analytics.deleteQuery')} className="text-rose-500 hover:text-rose-700" onClick={() => void handleDeleteSaved(s.id)}>
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            ))}
          </Card>
        </div>

        {/* ── Right: builder + results ── */}
        <div className="space-y-4">
          <Card className="p-4 space-y-4">
            <div className="flex flex-wrap items-end gap-3">
              <label className="text-sm">
                <span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.analytics.searchColumns')}</span>
                <input value={colSearch} onChange={(e) => setColSearch(e.target.value)} className="form-control w-44" />
              </label>
              <label className="text-sm">
                <span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.analytics.aggregate')}</span>
                <select value={agg} onChange={(e) => setAgg(e.target.value as MeasureRow['agg'])} className="form-control w-36">
                  <option value="sum">{t('reports.analytics.aggSum')}</option>
                  <option value="avg">{t('reports.analytics.aggAvg')}</option>
                  <option value="count">{t('reports.analytics.aggCount')}</option>
                  <option value="min">{t('reports.analytics.aggMin')}</option>
                  <option value="max">{t('reports.analytics.aggMax')}</option>
                </select>
              </label>
              {entry?.dateColumn && (
                <>
                  <label className="text-sm">
                    <span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.analytics.preset')}</span>
                    <select value={preset} onChange={(e) => applyPreset(e.target.value)} className="form-control">
                      <option value="all">{t('reports.analytics.presetAll')}</option>
                      <option value="today">{t('reports.analytics.presetToday')}</option>
                      <option value="month">{t('reports.analytics.presetMonth')}</option>
                      <option value="30">{t('reports.analytics.preset30')}</option>
                      <option value="90">{t('reports.analytics.preset90')}</option>
                      <option value="year">{t('reports.analytics.presetYear')}</option>
                    </select>
                  </label>
                  <label className="text-sm">
                    <span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.analytics.dateFrom')}</span>
                    <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="form-control" />
                  </label>
                  <label className="text-sm">
                    <span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.analytics.dateTo')}</span>
                    <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="form-control" />
                  </label>
                </>
              )}
              <Button variant="primary" leftIcon={<Play size={16} />} onClick={() => void run()} disabled={loading || colsLoading || selectedCols.length === 0 && groupBy.length === 0 && measures.length === 0}>
                {t('reports.analytics.run')}
              </Button>
              <Button variant="ghost" leftIcon={<RotateCcw size={14} />} onClick={() => { setFilters([]); setGroupBy([]); setMeasures([]); applyPreset('all'); setIncludeDeleted(false); setIncludeCancelled(false); }}>
                {t('common.reset', { default: 'إعادة ضبط' })}
              </Button>
            </div>

            {showToggles && (
              <div className="flex flex-wrap gap-4 text-sm">
                {supportsDeleted && (
                  <label className={cn('flex items-center gap-2', !canAudit && 'opacity-50')}>
                    <input type="checkbox" checked={includeDeleted} disabled={!canAudit} onChange={(e) => setIncludeDeleted(e.target.checked)} />
                    {t('reports.analytics.includeDeleted')}{!canAudit ? ` — ${t('reports.analytics.deletedNeedsPermission')}` : ''}
                  </label>
                )}
                {supportsCancelled && (
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={includeCancelled} onChange={(e) => setIncludeCancelled(e.target.checked)} />
                    {t('reports.analytics.includeCancelled')}
                  </label>
                )}
              </div>
            )}

            {colsLoading ? (
              <p className="text-sm text-zinc-400">{t('common.loading', { default: 'جارٍ التحميل…' })}</p>
            ) : (
              <>
                <div>
                  <p className="text-xs font-bold text-zinc-500 mb-1">{t('reports.analytics.selectColumns')} / {t('reports.analytics.groupBy')}</p>
                  <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto border rounded-lg p-2">
                    {shownCols.map((c) => {
                      const active = selectedCols.includes(c.name) || groupBy.includes(c.name);
                      return (
                        <span key={c.name} className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs', active ? 'border-primary-500 bg-primary-50 dark:bg-primary-950/40' : 'border-zinc-200 dark:border-zinc-700')}>
                          <button type="button" onClick={() => toggleIn(selectedCols, setSelectedCols, c.name)} title={c.name}>{colLabel(c)}</button>
                          <button type="button" className={cn('font-bold', groupBy.includes(c.name) ? 'text-primary-600' : 'text-zinc-400')} title={t('reports.analytics.groupBy')} onClick={() => toggleIn(groupBy, setGroupBy, c.name)}>G</button>
                        </span>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-zinc-400 mt-1">{t('reports.analytics.groupBy')}: G — {groupBy.join(', ') || '—'}</p>
                </div>
                <div>
                  <p className="text-xs font-bold text-zinc-500 mb-1">{t('reports.analytics.measures')} ({agg})</p>
                  <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto border rounded-lg p-2">
                    {shownCols.filter((c) => c.kind === 'measure' || c.type === 'number').map((c) => {
                      const active = measures.some((m) => m.column === c.name);
                      return (
                        <button key={c.name} type="button" title={c.name}
                          className={cn('rounded-full border px-2 py-0.5 text-xs', active ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40' : 'border-zinc-200 dark:border-zinc-700')}
                          onClick={() => setMeasures(active ? measures.filter((m) => m.column !== c.name) : [...measures, { column: c.name, agg }])}>
                          {colLabel(c)}
                        </button>
                      );
                    })}
                    {shownCols.filter((c) => c.kind === 'measure' || c.type === 'number').length === 0 && <span className="text-xs text-zinc-400">—</span>}
                  </div>
                </div>
              </>
            )}

            <div>
              <div className="flex items-center gap-2 mb-2">
                <Filter size={14} />
                <span className="text-xs font-bold text-zinc-500">{t('reports.analytics.filters')}</span>
                <Button size="sm" variant="outline" leftIcon={<Plus size={14} />} onClick={() => setFilters([...filters, { column: cols[0]?.name ?? '', op: 'eq', value: '', from: '', to: '' }])}>
                  {t('reports.analytics.addFilter')}
                </Button>
              </div>
              <div className="space-y-2">
                {filters.map((f, i) => {
                  const col = colByName.get(f.column);
                  const upd = (patch: Partial<FilterRow>) => setFilters(filters.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                  return (
                    <div key={i} className="flex flex-wrap items-center gap-2 rounded-lg border p-2">
                      <select value={f.column} onChange={(e) => upd({ column: e.target.value })} className="form-control w-44">
                        {cols.map((c) => <option key={c.name} value={c.name}>{colLabel(c)}</option>)}
                      </select>
                      <select value={f.op} onChange={(e) => upd({ op: e.target.value as FilterOp })} className="form-control w-32">
                        {OPS.map((o) => <option key={o.op} value={o.op}>{o.op === 'contains' ? t('reports.analytics.opsContains') : o.op === 'between' ? t('reports.analytics.opsBetween') : o.op === 'in' ? t('reports.analytics.opsIn') : o.op === 'isNull' ? t('reports.analytics.opsIsNull') : o.op === 'isNotNull' ? t('reports.analytics.opsIsNotNull') : o.label}</option>)}
                      </select>
                      {f.op === 'between' ? (
                        <>
                          <input type="date" value={f.from} onChange={(e) => upd({ from: e.target.value })} className="form-control w-40" />
                          <input type="date" value={f.to} onChange={(e) => upd({ to: e.target.value })} className="form-control w-40" />
                        </>
                      ) : f.op !== 'isNull' && f.op !== 'isNotNull' ? (
                        <input type={col?.type === 'date' ? 'date' : col?.type === 'number' ? 'number' : 'text'} value={f.value} onChange={(e) => upd({ value: e.target.value })} placeholder={f.op === 'in' ? 'a, b, c' : t('reports.analytics.value')} className="form-control flex-1 min-w-32" />
                      ) : null}
                      <Button size="sm" variant="ghost" onClick={() => setFilters(filters.filter((_, j) => j !== i))}>×</Button>
                    </div>
                  );
                })}
              </div>
            </div>
          </Card>

          {result && (
            <>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <Card className="p-3"><div className="text-xs text-zinc-500">{t('reports.analytics.rowsCount')}</div><div className="text-lg font-bold tabular-nums">{result.totalCount}</div></Card>
                {Object.entries(result.totals).slice(0, 3).map(([k, v]) => (
                  <Card key={k} className="p-3">
                    <div className="text-xs text-zinc-500 truncate">{colByName.get(k) ? colLabel(colByName.get(k)!) : k}</div>
                    <div className="text-lg font-bold tabular-nums">{MONEY_HINT.test(k) ? formatCurrency(v) : v.toLocaleString(lang === 'ar' ? 'ar-EG' : 'en-US')}</div>
                  </Card>
                ))}
              </div>
              <p className="text-[11px] text-zinc-400">{t('reports.analytics.totalsNote')}</p>

              {chartData.length > 0 && (
                <Card className="p-4">
                  <div className="flex items-center gap-2 mb-2">
                    <span className="text-xs font-bold text-zinc-500">{t('reports.analytics.chart')}</span>
                    <select value={chartType} onChange={(e) => setChartType(e.target.value as 'bar' | 'line')} className="form-control w-32">
                      <option value="bar">{t('reports.analytics.chartBar')}</option>
                      <option value="line">{t('reports.analytics.chartLine')}</option>
                      <option value="none">—</option>
                    </select>
                  </div>
                  {chartType !== 'none' && (
                    <div className="h-64" dir="ltr">
                      <ResponsiveContainer width="100%" height="100%">
                        {chartType === 'bar' ? (
                          <BarChart data={chartData}><CartesianGrid strokeDasharray="3 3" /><XAxis dataKey="name" /><YAxis /><Tooltip formatter={(v) => [`${Number(v).toLocaleString()}`, '']} /><Bar dataKey="value" fill="#2563eb" /></BarChart>
                        ) : (
                          <LineChart data={chartData}><CartesianGrid strokeDasharray="3 3" /><XAxis dataKey="name" /><YAxis /><Tooltip formatter={(v) => [`${Number(v).toLocaleString()}`, '']} /><Line type="monotone" dataKey="value" stroke="#2563eb" /></LineChart>
                        )}
                      </ResponsiveContainer>
                    </div>
                  )}
                </Card>
              )}

              <Card className="p-0 overflow-hidden">
                {result.rows.length === 0 ? (
                  <EmptyState icon="inbox" title={t('common.noData', { default: 'لا توجد بيانات' })} />
                ) : (
                  <Table data={result.rows} columns={tableColumns} keyExtractor={(r, i) => `${String(r.id ?? i)}-${i}`} />
                )}
              </Card>

              <div className="flex items-center gap-2 text-sm">
                <span>{t('reports.analytics.page')} {result.page} / {totalPages}</span>
                <Button size="sm" variant="outline" disabled={result.page <= 1 || loading} onClick={() => { setPage(result.page - 1); void run(buildSpec(result.page - 1)); }}>{t('reports.analytics.prev')}</Button>
                <Button size="sm" variant="outline" disabled={result.page >= totalPages || loading} onClick={() => { setPage(result.page + 1); void run(buildSpec(result.page + 1)); }}>{t('reports.analytics.next')}</Button>
                <select value={pageSize} onChange={(e) => { setPageSize(Number(e.target.value)); }} className="form-control w-28">
                  {[25, 50, 100, 200].map((n) => <option key={n} value={n}>{n} {t('reports.analytics.rowsCount')}</option>)}
                </select>
              </div>
            </>
          )}
          {loading && <p className="text-sm text-zinc-400">{t('common.loading', { default: 'جارٍ التحميل…' })}</p>}
        </div>
      </div>
    </div>
  );
};

export default AnalyticsExplorerPage;

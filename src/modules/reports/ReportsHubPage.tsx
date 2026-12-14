import React, { useMemo } from 'react';
import { BarChart2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useTranslation } from '@/core/i18n/useTranslation';
import { usePermission } from '@/modules/auth/hooks/usePermission';
import { REPORTS_CATALOG, REPORT_SECTION_ORDER } from './catalog';
import type { ReportCatalogEntry, ReportSection } from './shared/types';

const SECTION_LABEL_KEY: Record<ReportSection, string> = {
  finance: 'reports.sections.finance',
  sales: 'reports.sections.sales',
  purchases: 'reports.sections.purchases',
  inventory: 'reports.sections.inventory',
  manufacturing: 'reports.sections.manufacturing',
  hr: 'reports.sections.hr',
  crm: 'reports.sections.crm',
  legal: 'reports.sections.legal',
};

export const ReportsHubPage: React.FC = () => {
  const { t } = useTranslation();
  const canView = usePermission('reports.view');
  const canCustom = usePermission('reports.custom');

  // Hide the custom builder when lacking `reports.custom`.
  const visible = useMemo(() => REPORTS_CATALOG.filter((m) => m.id !== 'custom-builder' || canCustom), [canCustom]);

  const groups = useMemo(() => {
    const bySection = new Map<ReportSection, ReportCatalogEntry[]>();
    for (const m of visible) {
      const list = bySection.get(m.section) ?? [];
      list.push(m);
      bySection.set(m.section, list);
    }
    return REPORT_SECTION_ORDER
      .map((section) => ({ section, items: bySection.get(section) ?? [] }))
      .filter((g) => g.items.length > 0);
  }, [visible]);

  if (!canView) {
    return (
      <div className="flex items-center justify-center h-96">
        <div className="text-center">
          <BarChart2 size={48} className="mx-auto mb-4 text-slate-400" />
          <p className="text-lg font-medium text-slate-700 dark:text-slate-200">{t('reports.noPermission')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-8 animate-fade-in">
      {/* Gradient Header */}
      <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-blue-700 via-blue-600 to-indigo-600 shadow-xl shadow-blue-900/10 dark:shadow-blue-900/20">
        <div className="absolute top-0 right-0 w-48 h-48 opacity-15 bg-white rounded-full -translate-y-1/3 translate-x-1/4" />
        <div className="absolute bottom-0 left-0 w-24 h-24 opacity-10 bg-white rounded-full translate-y-1/3 -translate-x-1/4" />
        <div className="relative px-6 py-10 sm:px-8 sm:py-12 text-white">
          <div className="flex items-center gap-3 mb-3">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium tracking-wide text-blue-100 bg-white/10 px-2.5 py-1 rounded-full backdrop-blur-sm border border-white/10">
              <BarChart2 size={12} /> {t('sidebar.reports.title')}
            </span>
            <span className="inline-flex items-center gap-1 text-xs font-medium tracking-wide text-blue-100/60">{t('reports.hub.availableCount', { count: visible.length })}</span>
          </div>
          <h2 className="text-3xl font-extrabold tracking-tight mb-2">{t('sidebar.reports.title')}</h2>
          <p className="text-blue-100/80 text-base max-w-lg">{t('reports.hub.subtitle')}</p>
        </div>
      </div>

      {groups.map((group) => (
        <section key={group.section} className="space-y-3">
          <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400 px-1">
            {t(SECTION_LABEL_KEY[group.section], { default: group.section })}
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {group.items.map((module) => {
              const Icon = module.icon;
              return (
                <Link key={module.id} to={module.path} className="group block">
                  <div className="relative overflow-hidden h-full rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 hover:shadow-lg hover:border-blue-200 dark:hover:border-blue-800 transition-all cursor-pointer">
                    <div className={`absolute top-0 right-0 w-24 h-24 bg-gradient-to-br ${module.color ?? 'from-blue-600 to-blue-700'} opacity-[0.06] group-hover:opacity-[0.12] rounded-bl-full transition`} />
                    <div className="flex items-start gap-4">
                      <div className={`w-12 h-12 shrink-0 rounded-xl ${module.bg ?? 'bg-slate-100 dark:bg-slate-800'} border border-slate-200 dark:border-slate-700 flex items-center justify-center group-hover:scale-105 transition`}>
                        <Icon size={22} className="text-slate-700 dark:text-slate-300" />
                      </div>
                      <div className="min-w-0">
                        <h3 className="font-bold text-slate-900 dark:text-slate-50 truncate">{t(module.titleKey)}</h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed line-clamp-2">{t(module.descriptionKey)}</p>
                      </div>
                    </div>
                    <div className="mt-4 flex items-center gap-1 text-xs font-medium text-blue-600 dark:text-blue-400 group-hover:gap-2 transition-all">
                      {t('reports.hub.openReport')} <span aria-hidden>←</span>
                    </div>
                  </div>
                </Link>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
};

export default ReportsHubPage;

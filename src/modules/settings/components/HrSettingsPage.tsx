import React, { useState, useEffect, useCallback } from 'react';
import { Sliders, Save, Info } from 'lucide-react';import { Card, Button, Input, Can } from '@/core/ui/components';
import { SettingsHeader } from './SettingsHeader';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { getDbAdapter } from '@/core/database/adapters';
import { logAudit } from '@/core/utils/auditLogger';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useToastStore } from '@/core/store/toastStore';
import { DEFAULT_HR_POLICY } from '@/modules/hr/payrollEngine';

interface PolicyFields {
  annualDays: string;
  sickDays: string;
  emergencyDays: string;
  standardWorkHours: string;
  lateGraceMinutes: string;
  overtimeRate: string;
  eosFirstYearsMultiplier: string;
  eosBeyondYearsMultiplier: string;
  workStartTime: string;
  deductUnpaid: string; // 'true' | 'false'
}

/** Sanity bounds per numeric field — a typo like overtimeRate=100 must be
 *  refused in the form, not silently fed to every payroll run. */
const NUMERIC_BOUNDS: Partial<Record<keyof PolicyFields, [number, number]>> = {
  annualDays: [0, 366],
  sickDays: [0, 366],
  emergencyDays: [0, 366],
  standardWorkHours: [0.01, 24],
  lateGraceMinutes: [0, 480],
  overtimeRate: [0, 10],
  eosFirstYearsMultiplier: [0, 5],
  eosBeyondYearsMultiplier: [0, 5],
};

const POLICY_KEYS: Array<{ field: keyof PolicyFields; key: string; fallback: string }> = [
  { field: 'annualDays', key: 'hr.leave.annualDays', fallback: String(DEFAULT_HR_POLICY.annualLeaveDays) },
  { field: 'sickDays', key: 'hr.leave.sickDays', fallback: String(DEFAULT_HR_POLICY.sickLeaveDays) },
  { field: 'emergencyDays', key: 'hr.leave.emergencyDays', fallback: String(DEFAULT_HR_POLICY.emergencyLeaveDays) },
  { field: 'standardWorkHours', key: 'hr.standardWorkHours', fallback: String(DEFAULT_HR_POLICY.standardWorkHours) },
  { field: 'lateGraceMinutes', key: 'hr.lateGraceMinutes', fallback: String(DEFAULT_HR_POLICY.lateGraceMinutes) },
  { field: 'overtimeRate', key: 'hr.overtimeRate', fallback: String(DEFAULT_HR_POLICY.overtimeRate) },
  { field: 'eosFirstYearsMultiplier', key: 'hr.eos.firstYearsMultiplier', fallback: String(DEFAULT_HR_POLICY.eosFirstYearsMultiplier) },
  { field: 'eosBeyondYearsMultiplier', key: 'hr.eos.beyondYearsMultiplier', fallback: String(DEFAULT_HR_POLICY.eosBeyondYearsMultiplier) },
];

export const HrSettingsPage: React.FC = () => {
  const { t } = useTranslation();
  const addToast = useToastStore((s) => s.addToast);
  const activeCompany = useAppStore((state) => state.activeCompany);
  const user = useAuthStore((state) => state.user);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [form, setForm] = useState<PolicyFields>({
    annualDays: '21',
    sickDays: '30',
    emergencyDays: '30',
    standardWorkHours: '8',
    lateGraceMinutes: '15',
    overtimeRate: '1.5',
    eosFirstYearsMultiplier: '0.5',
    eosBeyondYearsMultiplier: '1',
    workStartTime: '08:00',
    deductUnpaid: 'true',
  });

  const load = useCallback(async () => {
    if (!activeCompany?.id) return;
    setIsLoading(true);
    try {
      const adapter = await getDbAdapter();
      const result = await adapter.query<{ key: string; value: string }>(
        `SELECT key, value FROM settings WHERE company_id = $1 AND key LIKE 'hr.%'`,
        [activeCompany.id]
      );
      if (result.success && result.rows) {
        const byKey = new Map(result.rows.map((r) => [r.key, r.value]));
        setForm((prev) => {
          const next = { ...prev };
          for (const def of POLICY_KEYS) {
            const v = byKey.get(def.key);
            if (v !== undefined && v !== '' && !Number.isNaN(Number(v))) next[def.field] = v;
          }
          const start = byKey.get('hr.workStartTime');
          if (start && /^([01]\d|2[0-3]):[0-5]\d$/.test(start)) next.workStartTime = start;
          const deduct = byKey.get('hr.payroll.deductUnpaidAbsences');
          if (deduct === 'true' || deduct === 'false') next.deductUnpaid = deduct;
          return next;
        });
      }
    } catch {
      // defaults remain
    } finally {
      setIsLoading(false);
    }
  }, [activeCompany?.id]);

  useEffect(() => { load(); }, [load]);

  const handleSave = async () => {
    if (!activeCompany?.id) return;
    // Validate: numeric AND inside sane bounds (work hours > 0 included).
    for (const def of POLICY_KEYS) {
      const v = Number(form[def.field]);
      const [min, max] = NUMERIC_BOUNDS[def.field] ?? [0, Number.POSITIVE_INFINITY];
      if (Number.isNaN(v) || v < min || v > max) {
        addToast('error', t('hr.policy.invalidNumber'));
        return;
      }
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(form.workStartTime)) {
      addToast('error', t('hr.policy.invalidNumber'));
      return;
    }
    setIsSaving(true);
    try {
      const adapter = await getDbAdapter();
      // ONE transaction for all keys — the old sequential loop could leave
      // half the policies saved when a later upsert failed.
      const allKeys: Array<{ key: string; value: string }> = [
        ...POLICY_KEYS.map((def) => ({ key: def.key, value: form[def.field] })),
        { key: 'hr.workStartTime', value: form.workStartTime },
        { key: 'hr.payroll.deductUnpaidAbsences', value: form.deductUnpaid },
      ];
      const statements = allKeys.map((k) => ({
        sql: `INSERT INTO settings (id, company_id, key, value, category) VALUES ($1, $2, $3, $4, 'hr')
              ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        params: [crypto.randomUUID(), activeCompany.id, k.key, k.value],
      }));
      const txResult = await adapter.transaction(statements);
      if (!txResult.success) throw new Error(txResult.error || 'save failed');
      await logAudit({
        userId: user?.id || 'system',
        username: user?.username,
        action: 'update',
        tableName: 'settings',
        recordId: 'hr-policies',
        recordLabel: 'hr.policy',
        companyId: activeCompany.id,
      });
      addToast('success', t('hr.policy.saved'));
    } catch {
      addToast('error', t('common.error'));
    } finally {
      setIsSaving(false);
    }
  };

  const num = (v: string) => (Number.isNaN(Number(v)) || Number(v) <= 0 ? undefined : Number(v));

  return (
    <div className="p-6 space-y-6">
      <SettingsHeader
        icon={Sliders}
        title={t('hr.policy.title')}
        subtitle={t('hr.policy.subtitle')}
      />

      <div className="flex items-start gap-2 text-xs text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-slate-800/40 rounded-lg p-3 border border-slate-200 dark:border-slate-700">
        <Info size={14} className="mt-0.5 shrink-0" />
        <span>{t('hr.policy.hint')}</span>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Leave balances */}
        <Card noPadding className="overflow-hidden">
          <div className="bg-gradient-to-br from-violet-600 to-violet-700 text-white p-4">
            <h3 className="font-bold text-sm">{t('hr.policy.leaveTitle')}</h3>
          </div>
          <div className="p-4 space-y-4">
            <Input
              label={t('hr.policy.annualDays')}
              type="number"
              min={0}
              max={366}
              value={form.annualDays}
              onChange={(e) => setForm((p) => ({ ...p, annualDays: e.target.value }))}
              disabled={isLoading}
            />
            <Input
              label={t('hr.policy.sickDays')}
              type="number"
              min={0}
              max={366}
              value={form.sickDays}
              onChange={(e) => setForm((p) => ({ ...p, sickDays: e.target.value }))}
              disabled={isLoading}
            />
            <Input
              label={t('hr.policy.emergencyDays')}
              type="number"
              min={0}
              max={366}
              value={form.emergencyDays}
              onChange={(e) => setForm((p) => ({ ...p, emergencyDays: e.target.value }))}
              disabled={isLoading}
            />
            <p className="text-[11px] text-slate-400">
              {t('hr.leaves.unpaidLabel')}: {t('hr.leaves.uncapped')}
            </p>
          </div>
        </Card>

        {/* Work & overtime */}
        <Card noPadding className="overflow-hidden">
          <div className="bg-gradient-to-br from-sky-600 to-sky-700 text-white p-4">
            <h3 className="font-bold text-sm">{t('hr.policy.workTitle')}</h3>
          </div>
          <div className="p-4 space-y-4">
            <Input
              label={t('hr.policy.standardWorkHours')}
              type="number"
              min={0.01}
              max={24}
              step="0.01"
              value={form.standardWorkHours}
              onChange={(e) => setForm((p) => ({ ...p, standardWorkHours: e.target.value }))}
              disabled={isLoading}
            />
            <Input
              label={t('hr.policy.workStartTime')}
              type="time"
              value={form.workStartTime}
              onChange={(e) => setForm((p) => ({ ...p, workStartTime: e.target.value }))}
              disabled={isLoading}
            />
            <Input
              label={t('hr.policy.lateGraceMinutes')}
              type="number"
              min={0}
              max={480}
              value={form.lateGraceMinutes}
              onChange={(e) => setForm((p) => ({ ...p, lateGraceMinutes: e.target.value }))}
              disabled={isLoading}
            />
            <Input
              label={t('hr.policy.overtimeRate')}
              type="number"
              min={0}
              max={10}
              step="0.01"
              value={form.overtimeRate}
              onChange={(e) => setForm((p) => ({ ...p, overtimeRate: e.target.value }))}
              disabled={isLoading}
            />
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1">{t('hr.policy.deductUnpaid')}</label>
              <select
                value={form.deductUnpaid}
                onChange={(e) => setForm((p) => ({ ...p, deductUnpaid: e.target.value }))}
                className="form-control"
                disabled={isLoading}
                aria-label={t('hr.policy.deductUnpaid')}
              >
                <option value="true">{t('common.yes')}</option>
                <option value="false">{t('common.no')}</option>
              </select>
              <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">{t('hr.policy.deductUnpaidHint')}</p>
            </div>
          </div>
        </Card>

        {/* End of service */}
        <Card noPadding className="overflow-hidden">
          <div className="bg-gradient-to-br from-emerald-600 to-emerald-700 text-white p-4">
            <h3 className="font-bold text-sm">{t('hr.policy.eosTitle')}</h3>
          </div>
          <div className="p-4 space-y-4">
            <Input
              label={t('hr.policy.eosFirstYearsMultiplier')}
              type="number"
              min={0}
              max={5}
              step="0.01"
              value={form.eosFirstYearsMultiplier}
              onChange={(e) => setForm((p) => ({ ...p, eosFirstYearsMultiplier: e.target.value }))}
              disabled={isLoading}
            />
            <Input
              label={t('hr.policy.eosBeyondYearsMultiplier')}
              type="number"
              min={0}
              max={5}
              step="0.01"
              value={form.eosBeyondYearsMultiplier}
              onChange={(e) => setForm((p) => ({ ...p, eosBeyondYearsMultiplier: e.target.value }))}
              disabled={isLoading}
            />
            <div className="text-[11px] text-slate-400 leading-relaxed">
              {t('hr.eos.previewTitle')}: {num(form.eosFirstYearsMultiplier ?? '0')} × 5 + {num(form.eosBeyondYearsMultiplier ?? '0')} × (n − 5)
            </div>
          </div>
        </Card>
      </div>

      <div className="flex justify-end">
        <Can action="edit" module="settings">
          <Button
            variant="primary"
            leftIcon={<Save size={16} />}
            onClick={handleSave}
            disabled={isSaving || isLoading || !activeCompany?.id}
          >
            {isSaving ? t('settings.common.saving') : t('hr.policy.save')}
          </Button>
        </Can>
      </div>
    </div>
  );
};

export default HrSettingsPage;

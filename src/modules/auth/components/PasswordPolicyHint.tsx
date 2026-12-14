import React from 'react';
import { Check, X } from 'lucide-react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { passwordPolicyChecks } from '../api';

/**
 * Live password-policy checklist (length / letter / digit) rendered under
 * password inputs while the user types — the same checks the server
 * enforces (canonical policy in auth/api.ts), so a valid password is
 * visible as valid before submit instead of failing with a generic error.
 */
export const PasswordPolicyHint: React.FC<{ password: string }> = ({ password }) => {
  const { t } = useTranslation();
  if (!password) return null;
  const checks = passwordPolicyChecks(password);
  const rows: Array<{ ok: boolean; label: string }> = [
    { ok: checks.length, label: t('auth.users.pwCheckLength', { default: '12 حرفاً على الأقل' }) },
    { ok: checks.letter, label: t('auth.users.pwCheckLetter', { default: 'يحوي حرفاً' }) },
    { ok: checks.digit, label: t('auth.users.pwCheckDigit', { default: 'يحوي رقماً' }) },
  ];
  return (
    <ul className="mt-1.5 space-y-0.5 text-xs" aria-live="polite">
      {rows.map((row) => (
        <li
          key={row.label}
          className={`flex items-center gap-1.5 ${row.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400 dark:text-slate-500'}`}
        >
          {row.ok ? <Check size={13} className="shrink-0" /> : <X size={13} className="shrink-0" />}
          {row.label}
        </li>
      ))}
    </ul>
  );
};

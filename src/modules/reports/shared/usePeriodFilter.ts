import { useCallback, useMemo, useState } from 'react';

export type PeriodPreset = 'all' | '30' | '90' | '180' | 'year';

export interface PeriodFilterState {
  preset: PeriodPreset;
  from: string;
  to: string;
}

/** Local (non-UTC) date-of-month helpers — avoid the classic TZ-midnight bug. */
function toDateString(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function todayLocal(): string {
  return toDateString(new Date());
}

export function usePeriodFilter() {
  const [preset, setPreset] = useState<PeriodPreset>('90');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const range = useMemo<PeriodFilterState>(() => {
    const today = new Date();
    let presetFrom = '';
    let presetTo = '';
    if (preset !== 'all') presetTo = todayLocal();
    if (preset === '30') presetFrom = toDateString(new Date(today.getTime() - 30 * 86400000));
    else if (preset === '90') presetFrom = toDateString(new Date(today.getTime() - 90 * 86400000));
    else if (preset === '180') presetFrom = toDateString(new Date(today.getTime() - 180 * 86400000));
    else if (preset === 'year') presetFrom = `${today.getFullYear()}-01-01`;
    // Manual `from`/`to` (when set) override the preset bounds; previously
    // `range` silently ignored `setFrom`/`setTo`.
    return { preset, from: from || presetFrom, to: to || presetTo };
  }, [preset, from, to]);

  const resetPreset = useCallback(() => {
    setPreset('90');
    setFrom('');
    setTo('');
  }, []);

  return { preset, setPreset, from, setFrom, to, setTo, range, resetPreset };
}

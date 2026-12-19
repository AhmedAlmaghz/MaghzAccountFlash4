import { useCallback, useMemo } from 'react';
import { useSettings } from './useSettings';
import { useAppStore } from '@/core/store';
import { formatHumanNumber } from '@/core/reports/formatters';
import { parseDateValue } from './date';

const DEFAULT_DECIMAL_PLACES = 2;
const DEFAULT_DATE_FORMAT = 'yyyy-MM-dd';
const DEFAULT_CALENDAR: 'gregorian' | 'hijri' = 'gregorian';
const DEFAULT_CURRENCY = 'YER';

const HIJRI_LOCALE = 'ar-SA-u-ca-islamic-umalqura';
const GREGORIAN_LOCALE = 'ar-YE';
const EN_LOCALE = 'en-US';

/**
 * `Intl` locale = calendar + **app language**. Previously always Arabic
 * (`ar-YE`/`ar-SA-islamic`), so English mode still rendered Arabic-Indic
 * digits/currency/date. Hijri keeps Arabic calendar; gregorian + en -> en-US.
 */
function getCalendarLocale(calendar: 'gregorian' | 'hijri', isEnglish = false): string {
  if (calendar === 'hijri') return HIJRI_LOCALE;
  return isEnglish ? EN_LOCALE : GREGORIAN_LOCALE;
}

function normalizeDateFormat(format: string): string {
  switch (format) {
    case 'dd/MM/yyyy':
    case 'yyyy/MM/dd':
    case 'yyyy-MM-dd':
    case 'yyyy':
    case 'dd-MM-yyyy':
      return format;
    default:
      return 'yyyy-MM-dd';
  }
}

interface Formatters {
  formatCurrency: (value: number | string, currencyCode?: string) => string;
  formatDate: (date: Date | string) => string;
  formatDateTime: (date: Date | string) => string;
  formatNumber: (value: number | string, decimals?: number) => string;
  formatHumanNumber: (value: number | string, decimals?: number) => string;
  decimalPlaces: number;
  dateFormat: string;
  calendar: 'gregorian' | 'hijri';
  defaultCurrency: string;
  locale: string;
}

export function useFormatters(companyId?: string): Formatters {
  const activeCompany = useAppStore((state) => state.activeCompany);
  const resolvedCompanyId = companyId ?? activeCompany?.id ?? '';
  const { settings } = useSettings(resolvedCompanyId);

  // Store first: it is refreshed synchronously on company save, while the
  // DB-backed settings only reload when the company id changes (stale after
  // a save). `??` (never `||`) keeps an explicit 0-decimal setting intact.
  const decimalPlaces = activeCompany?.decimalPlaces ?? settings?.decimalPlaces ?? DEFAULT_DECIMAL_PLACES;
  const dateFormat = activeCompany?.dateFormat ?? settings?.dateFormat ?? DEFAULT_DATE_FORMAT;
  const calendar = activeCompany?.calendar ?? settings?.calendar ?? DEFAULT_CALENDAR;
  const language = useAppStore((state) => state.language);
  const defaultCurrency = activeCompany?.currency ?? settings?.defaultCurrency ?? DEFAULT_CURRENCY;

  const locale = useMemo(() => getCalendarLocale(calendar, language === 'en'), [calendar, language]);
  const normalizedFormat = useMemo(() => normalizeDateFormat(dateFormat), [dateFormat]);

  const formatCurrency = useCallback((value: number | string, currencyCode?: string) => {
    const num = typeof value === 'string' ? Number(value) : value;
    if (isNaN(num)) return '-';
    const code = currencyCode ?? defaultCurrency;
    try {
      return new Intl.NumberFormat(locale, {
        style: 'currency',
        currency: code,
        minimumFractionDigits: decimalPlaces,
        maximumFractionDigits: decimalPlaces,
      }).format(num);
    } catch {
      return new Intl.NumberFormat(locale, {
        style: 'decimal',
        minimumFractionDigits: decimalPlaces,
        maximumFractionDigits: decimalPlaces,
      }).format(num);
    }
  }, [decimalPlaces, defaultCurrency, locale]);

  const formatHumanNumberValue = useCallback((value: number | string, decimals?: number) => {
    const num = typeof value === 'string' ? Number(value) : value;
    if (!Number.isFinite(num)) return '-';
    return formatHumanNumber(value, decimals ?? decimalPlaces, locale) || '-';
  }, [decimalPlaces, locale]);

  // `formatNumber` kept as the app-facing alias; both route through
  // `formatHumanNumber` with the company-aware locale + decimal places.
  const formatNumber = formatHumanNumberValue;

  const formatParts = useCallback((date: Date, includeTime: boolean) => {
    const calendarConfig = calendar === 'hijri'
      ? { calendar: 'islamic' as const }
      : {};
    return new Intl.DateTimeFormat(locale, {
      ...calendarConfig,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(includeTime ? { hour: '2-digit', minute: '2-digit' } : {}),
    }).formatToParts(date);
  }, [calendar, locale]);

  const formatByPattern = useCallback((parts: Intl.DateTimeFormatPart[], pattern: string) => {
    const lookup = (type: string) => parts.find(p => p.type === type)?.value ?? '';
    return pattern
      .replace(/yyyy/g, lookup('year'))
      .replace(/MM/g, lookup('month'))
      .replace(/dd/g, lookup('day'));
  }, []);

  const formatDate = useCallback((date: Date | string) => {
    // Guard: null/undefined/empty inputs crash new Date()/getTime — return
    // '-' instead (rows without a date column must not explode the table).
    if (date === null || date === undefined || date === '') return '-';
    const d = typeof date === 'string' ? parseDateValue(date) : date;
    if (isNaN(d.getTime())) return '-';
    try {
      const parts = formatParts(d, false);
      const formatted = formatByPattern(parts, normalizedFormat);
      return calendar === 'hijri' ? `${formatted} هـ` : formatted;
    } catch {
      return '-';
    }
  }, [normalizedFormat, calendar, formatParts, formatByPattern]);

  const formatDateTime = useCallback((date: Date | string) => {
    if (date === null || date === undefined || date === '') return '-';
    const d = typeof date === 'string' ? parseDateValue(date) : date;
    if (isNaN(d.getTime())) return '-';
    try {
      const parts = formatParts(d, true);
      const lookup = (type: string) => parts.find(p => p.type === type)?.value ?? '';
      const dateStr = formatByPattern(parts, normalizedFormat);
      const timeStr = `${lookup('hour')}:${lookup('minute')}`;
      return calendar === 'hijri' ? `${dateStr} ${timeStr} هـ` : `${dateStr} ${timeStr}`;
    } catch {
      return '-';
    }
  }, [normalizedFormat, calendar, formatParts, formatByPattern]);

  return {
    formatCurrency,
    formatDate,
    formatDateTime,
    formatNumber,
    formatHumanNumber: formatHumanNumberValue,
    decimalPlaces,
    dateFormat,
    calendar,
    defaultCurrency,
    locale,
  };
}

export { formatHumanNumber } from '@/core/reports/formatters';

export default useFormatters;

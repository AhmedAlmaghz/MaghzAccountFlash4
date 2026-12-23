import ar from './ar.json';
import en from './en.json';
import { useAppStore } from '@/core/store';

export type StaticLang = 'ar' | 'en';

function currentLanguage(): StaticLang {
  try {
    return useAppStore.getState().language === 'en' ? 'en' : 'ar';
  } catch {
    return 'ar';
  }
}

/**
 * Non-hook translation for plain TS modules (API wrappers, error mappers).
 * Same key lookup + `{{param}}` interpolation as useTranslation().t, reading
 * the active language from the store (Arabic by default).
 */
export function translate(key: string, params?: Record<string, string | number>, lang?: StaticLang): string {
  const dict = ((lang ?? currentLanguage()) === 'en' ? en : ar) as unknown as Record<string, unknown>;
  let value: unknown = dict;
  for (const part of key.split('.')) {
    if (value && typeof value === 'object' && part in value) {
      value = (value as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  if (typeof value !== 'string') return key;
  if (!params) return value;
  return value.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    name in params ? String(params[name]) : `{{${name}}}`,
  );
}

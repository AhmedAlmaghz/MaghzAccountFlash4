import { describe, it, expect } from 'vitest';
import { translate } from './translate';

describe('translate (non-hook i18n)', () => {
  it('resolves dotted keys in Arabic by default', () => {
    expect(translate('managed.limits.usersReached')).toContain('الحد الأقصى');
  });

  it('honours an explicit language', () => {
    expect(translate('managed.limits.usersReached', undefined, 'en')).toContain('user limit');
    expect(translate('managed.limits.companiesReached', undefined, 'en')).toContain('company limit');
  });

  it('interpolates {{param}} placeholders and leaves unknown ones visible', () => {
    expect(translate('managed.ai.jevOk', { model: 'jev-1', ms: 42 }, 'en')).toContain('jev-1');
    expect(translate('managed.ai.jevOk', { model: 'jev-1', ms: 42 }, 'en')).toContain('42');
    expect(translate('managed.ai.jevOk', { model: 'jev-1' }, 'en')).toContain('{{ms}}');
  });

  it('returns the key itself when it is missing', () => {
    expect(translate('managed.limits.doesNotExist')).toBe('managed.limits.doesNotExist');
    expect(translate('managed.limits', undefined, 'en')).toBe('managed.limits');
  });
});

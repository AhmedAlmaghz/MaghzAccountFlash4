import { describe, it, expect } from 'vitest';
import { meetsPasswordPolicy, passwordPolicyChecks } from './api';

/**
 * Canonical policy regression (2026-12-14 report): creating a user failed
 * with "8 characters" guidance while every layer actually required 12 —
 * and Arabic-Indic digits never counted. One policy, everywhere:
 * 12+ chars, a letter (Latin/Arabic), a digit (ASCII/Arabic-Indic/Persian).
 */
describe('canonical password policy', () => {
  it('accepts 12+ chars with letter + ASCII digit', () => {
    expect(meetsPasswordPolicy('Abcdefghij12')).toBe(true);
    expect(passwordPolicyChecks('Abcdefghij12')).toEqual({ length: true, letter: true, digit: true });
  });

  it('rejects 8–11 chars even with letter + digit (the reported trap)', () => {
    expect(meetsPasswordPolicy('Abcdefg12')).toBe(false); // 9 chars
    expect(passwordPolicyChecks('Abcdefg12').length).toBe(false);
    expect(meetsPasswordPolicy('abcd1234')).toBe(false); // 8 chars
  });

  it('counts Arabic-Indic and Persian digits as digits', () => {
    expect(meetsPasswordPolicy('كلمةمرورقوية١٢٣')).toBe(true);
    expect(meetsPasswordPolicy('StrongPass۰۱۲')).toBe(true);
    expect(passwordPolicyChecks('كلمةمرورقوية١٢٣').digit).toBe(true);
  });

  it('counts Arabic letters as letters', () => {
    expect(passwordPolicyChecks('كلمةمرورقوية123').letter).toBe(true);
  });

  it('rejects missing letter or missing digit', () => {
    expect(meetsPasswordPolicy('123456789012')).toBe(false);
    expect(meetsPasswordPolicy('abcdefghijkl')).toBe(false);
    expect(meetsPasswordPolicy('')).toBe(false);
    expect(meetsPasswordPolicy(undefined as unknown as string)).toBe(false);
  });
});

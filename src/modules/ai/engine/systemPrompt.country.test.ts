import { describe, it, expect, beforeEach } from 'vitest';
import { buildSystemPrompt } from './systemPrompt';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';

describe('buildSystemPrompt — tax country, POS, tax period & fixed assets rules', () => {
  beforeEach(() => {
    useAuthStore.getState().logout();
    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة', currency: 'YER' } });
  });

  it('shows tax country from liveContext alongside VAT rate and tax.country_code source rule', () => {
    const prompt = buildSystemPrompt({ tools: [], liveContext: { vatRate: 15, countryCode: 'SA' } });
    expect(prompt).toContain('SA');
    expect(prompt).toContain('15%');
    expect(prompt).toContain('tax.country_code');
  });

  it('asks for country when liveContext lacks it (never defaulting to 15%; YE 0% valid)', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('not set');
    expect(prompt).toContain('tax.country_code');
    expect(prompt).toContain('YE Yemen 0%');
    expect(prompt).toContain('valid configured');
  });

  it('carries POS rule: check active shift first and never invent shiftId', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('pos.get_active_shift');
    expect(prompt).toContain('shiftId never invented');
    expect(prompt).toContain('CASH');
  });

  it('carries VAT return JE-leg rule and closed-period rejection rule', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('tax.vat_return');
    expect(prompt).toContain('posted journal legs');
    expect(prompt).toContain('الفترة المغلقة');
  });

  it('carries fixed-assets / year-end rule: previewOnly=true first, irreversible close, depreciation tool', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('previewOnly=true');
    expect(prompt).toContain('IRREVERSIBLE');
    expect(prompt).toContain('accounting.run_depreciation');
  });
});

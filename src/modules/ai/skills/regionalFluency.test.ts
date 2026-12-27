import { describe, it, expect, beforeAll } from 'vitest';
import { regionalFluencySkill } from './regionalFluency';
import { registerSkills, getAllSkills, clearSkillRegistry } from './registry';
import { ensureSkillsRegistered } from './index';

/**
 * The regional-fluency skill contract: always-on, registered with the others,
 * and its content carries the dialect map + regional VAT knowledge the
 * accountant-agent needs to understand local phrasing.
 */
describe('regionalFluency skill', () => {
  beforeAll(() => {
    clearSkillRegistry();
    registerSkills([regionalFluencySkill]);
  });

  it('is always-on with regional tags', () => {
    expect(regionalFluencySkill.loadingMode).toBe('always');
    expect(regionalFluencySkill.tags).toContain('dialect');
  });

  it('content covers the five major dialect regions', () => {
    const c = regionalFluencySkill.content;
    for (const region of ['اليمن', 'الخليج', 'مصر', 'الشام', 'مغربي']) {
      expect(c).toContain(region);
    }
  });

  it('maps the signature Yemeni/Gulf/Egyptian phrases', () => {
    const c = regionalFluencySkill.content;
    expect(c).toContain('محفظة جيب');
    expect(c).toContain('الصراف');
    expect(c).toContain('كسر');
    expect(c).toContain('دستة');
  });

  it('documents regional VAT norms but defers to company settings', () => {
    const c = regionalFluencySkill.content;
    expect(c).toContain('15%');
    expect(c).toContain('5%');
    expect(c).toContain('14%');
    expect(c).toMatch(/apply the company's actual VAT setting/i);
    // Canonical skill reference is English, while example dialect phrases stay Arabic.
    expect(c).toContain('## Regional Dialects');
  });

  it('documents Hijri-to-Gregorian date disclosure on critical documents', () => {
    expect(regionalFluencySkill.content).toContain('Hijri');
    expect(regionalFluencySkill.content).toMatch(/state the converted Gregorian date/i);
  });

  it('replies in the user language even for Maghrebi French/Arabic code-switching', () => {
    expect(regionalFluencySkill.content).toMatch(/if the message is primarily French, reply in French/i);
  });

  it('registers through the standard skills bootstrap', () => {
    clearSkillRegistry();
    ensureSkillsRegistered();
    const all = getAllSkills();
    expect(all.some((s) => s.id === 'regional-fluency')).toBe(true);
    expect(all.length).toBeGreaterThanOrEqual(7);
  });
});

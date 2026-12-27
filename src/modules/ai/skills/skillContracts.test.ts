import { describe, it, expect, beforeAll } from 'vitest';
import { ensureToolsRegistered } from '../tools';
import { getAllTools, clearToolRegistry } from '../tools/registry';
import { ensureSkillsRegistered, getAllSkills } from './index';
import { selectActiveSkills } from './registry';
import { ANALYTICS_CATALOG } from '@/core/analytics/catalog';
import { useAuthStore } from '@/modules/auth/store';

/**
 * CI gates for the skill library (English canonical reference, real tool/view
 * names only, multilingual triggers).
 */
const SETTING_KEYS = new Set(['tax.country_code', 'invoice.showVat', 'ai.token_budget_per_session']);
const TOOL_NAME_RE =
  /\b(app|core|ai|sales|purchases|inventory|hr|crm|manufacturing|accounting|settings|tax|pos|reports|read|search|diagnose|jev)\.[a-z0-9_]+\b/g;
const VIEW_NAME_RE = /\bv_[a-z0-9_]+\b/g;

describe('skill contracts (CI gate)', () => {
  let registeredTools: Set<string>;
  let registeredViews: Set<string>;

  beforeAll(() => {
    clearToolRegistry();
    ensureToolsRegistered();
    useAuthStore.setState({
      user: {
        id: 'test-admin', username: 'admin', fullName: 'Admin', role: 'super_admin',
        companyId: '00000000-0000-0000-0000-000000000001', isActive: true,
      } as never,
      permissions: [],
    });
    ensureSkillsRegistered();
    registeredTools = new Set(getAllTools().map((t) => t.name));
    registeredViews = new Set(ANALYTICS_CATALOG.map((v) => v.name));
  });

  it('every built-in skill declares English canonical metadata and non-Arabic-header content', () => {
    for (const s of getAllSkills()) {
      expect(s.nameEn, `${s.id} missing nameEn`).toBeTruthy();
      expect(s.descriptionEn, `${s.id} missing descriptionEn`).toBeTruthy();
      expect(s.content, `${s.id} content should be English canonical`).not.toMatch(/^##\s+[\u0600-\u06FF]/m);
    }
  });

  it('every concrete tool name mentioned in skills exists in the real registry', () => {
    for (const s of getAllSkills()) {
      const text = [s.content, ...(s.examples ?? []).map((e) => e.user + ' ' + e.assistant)].join('\n');
      const names = new Set((text.match(TOOL_NAME_RE) ?? []).filter((n) => !SETTING_KEYS.has(n)));
      const missing = [...names].filter((n) => !registeredTools.has(n));
      expect(missing, `${s.id} references non-existent tools: ${missing.join(', ')}`).toEqual([]);
    }
  });

  it('every analytics view name mentioned in skills exists in ANALYTICS_CATALOG', () => {
    for (const s of getAllSkills()) {
      const views = new Set(s.content.match(VIEW_NAME_RE) ?? []);
      const missing = [...views].filter((v) => !registeredViews.has(v));
      expect(missing, `${s.id} references non-existent analytics views: ${missing.join(', ')}`).toEqual([]);
    }
  });

  it('skills load on French and Spanish commands and replies do not force Arabic', () => {
    const tools = getAllTools();
    const frIds = selectActiveSkills({ userMessage: 'Crée une facture de vente et comptabilise-la', visibleTools: tools }).map((s) => s.id);
    const esIds = selectActiveSkills({ userMessage: 'Crea una factura y contabiliza el recibo con gráfico PDF', visibleTools: tools }).map((s) => s.id);
    expect(frIds.length).toBeGreaterThan(0);
    expect(esIds).toContain('report-visualization');
    // Always-on Arabic writer explicitly scopes Arabic typography to Arabic replies.
    const writer = getAllSkills().find((s) => s.id === 'arabic-business-writer')!;
    expect(writer.content).toMatch(/Language fidelity/);
  });
});

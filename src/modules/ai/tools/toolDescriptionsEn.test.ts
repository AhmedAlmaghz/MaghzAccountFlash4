import { describe, it, expect, beforeAll } from 'vitest';
import { ensureToolsRegistered } from './index';
import { getAllTools, getVisibleTools, toLlmTools, clearToolRegistry } from './registry';
import { EN_TOOL_DESCRIPTIONS } from './toolDescriptionsEn';
import { useAuthStore } from '@/modules/auth/store';

/**
 * CI gate — every tool schema sent to the LLM has canonical English tool &
 * parameter descriptions (and never stale Arabic ghost-tool prescriptions).
 */
const SETTING_KEYS = new Set(['tax.country_code', 'invoice.showVat', 'tax.country', 'paymentType']);

function collectParameterDescriptions(schema: unknown, out: string[] = [], depth = 0): string[] {
  if (!schema || typeof schema !== 'object' || depth > 6) return out;
  const rec = schema as Record<string, unknown>;
  if (typeof rec.description === 'string') out.push(rec.description);
  if (rec.properties && typeof rec.properties === 'object') {
    for (const sub of Object.values(rec.properties as Record<string, unknown>)) {
      collectParameterDescriptions(sub, out, depth + 1);
    }
  }
  if (rec.items) collectParameterDescriptions(rec.items, out, depth + 1);
  return out;
}

describe('toLlmTools — English canonical wire schemas (CI gate)', () => {
  beforeAll(() => {
    clearToolRegistry();
    ensureToolsRegistered();
    useAuthStore.setState({
      user: { id: 'u', username: 'admin', fullName: 'Admin', role: 'super_admin', companyId: 'c', isActive: true } as never,
      permissions: [],
    });
  });

  it('every registered tool has an English wire description without Arabic characters', () => {
    const defs = getAllTools();
    const llm = toLlmTools(defs);
    expect(defs.length).toBeGreaterThanOrEqual(290);
    const arabic = llm.filter((t) => /[\u0600-\u06FF]/.test(t.function.description));
    expect(arabic.map((t) => t.function.name)).toEqual([]);
  });

  it('every parameter description on the wire is English (no Arabic-only parameter hints)', () => {
    for (const t of toLlmTools(getVisibleTools())) {
      const descs = collectParameterDescriptions(t.function.parameters);
      const arabic = descs.filter((d) => /[\u0600-\u06FF]/.test(d));
      expect(arabic, `${t.function.name} has Arabic parameter descriptions: ${arabic.slice(0, 2).join(' | ')}`).toEqual([]);
    }
  });

  it('curated overlay covers all real tools explicitly (no generic fallback needed in production)', () => {
    const uncovered = getAllTools().filter((t) => !EN_TOOL_DESCRIPTIONS[t.name]);
    expect(uncovered.map((t) => t.name)).toEqual([]);
  });

  it('wire descriptions do not point to ghost search tools like sales.get_quotations', () => {
    const registered = new Set(getAllTools().map((t) => t.name));
    const ghostRefs: string[] = [];
    for (const t of toLlmTools(getAllTools())) {
      const refs = t.function.description.match(/\b(?:sales|purchases|inventory|accounting|crm|hr|manufacturing|settings)\.[a-z_]+\b/g) ?? [];
      for (const r of refs) {
        if (!registered.has(r) && !SETTING_KEYS.has(r)) ghostRefs.push(`${t.function.name} -> ${r}`);
      }
    }
    expect(ghostRefs).toEqual([]);
  });
});

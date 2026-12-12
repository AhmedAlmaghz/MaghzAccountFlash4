import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Phase-29 boot-gate regression (static contract — rendering main.tsx
 * drags the whole router/fonts graph and starves the threads worker on
 * loaded machines; the invariants below are what actually matter):
 *
 * Live failure: local PG already populated (company+admin+accounts) but
 * the persisted onboarding `completed` flag was false (cleared storage /
 * seeded on another device) → wizard forever → re-seed no-ops (company
 * exists) → "seeds forever, DB unaffected".
 *
 * Pins:
 *  1. main.tsx probes hasCompany before trusting completed=false.
 *  2. The splash covers the probe window (no wizard flash).
 *  3. finish-step updateConfig is skipped without URL/explicit parts.
 *  4. Both adapters implement hasCompany; the type declares it optional.
 */
const root = process.cwd();
const main = readFileSync(join(root, 'src/main.tsx'), 'utf8');
const wizard = readFileSync(join(root, 'src/app/onboarding/OnboardingWizard.tsx'), 'utf8');
const pgAdapter = readFileSync(join(root, 'src/core/database/adapters/electronPgAdapter.ts'), 'utf8');
const liteAdapter = readFileSync(join(root, 'src/core/database/adapters/pgliteAdapter.ts'), 'utf8');
const types = readFileSync(join(root, 'src/core/database/adapters/types.ts'), 'utf8');

describe('boot probe contract (Phase-29)', () => {
  it('main.tsx probes hasCompany when completed is false and flips completed', () => {
    expect(main).toMatch(/adapter\.hasCompany\?\.\(\)/);
    // Only an explicit successful exists=true may skip onboarding; a bare
    // result object / failure envelope must not.
    expect(main).toMatch(/probe\?\.success && probe\.exists === true/);
    expect(main).toMatch(/setCompleted\(true\)/);
    expect(main).toMatch(/bootProbed/);
  });

  it('renders a splash (not the wizard) while the probe is pending', () => {
    expect(main).toMatch(/if \(!bootProbed\)/);
    expect(main).toMatch(/<OnboardingWizard \/>/);
    const splashIdx = main.indexOf('if (!bootProbed)');
    const wizardIdx = main.indexOf('<OnboardingWizard />');
    expect(splashIdx).toBeGreaterThan(-1);
    expect(wizardIdx).toBeGreaterThan(splashIdx);
  });

  it('finish step skips updateConfig unless a pasted URL is held this session', () => {
    // Stricter than no-parts: persisted DEFAULT parts are always non-empty,
    // so only an in-memory pasted URL may repoint the pool (Phase-29).
    expect(wizard).toMatch(/const hasUrl = !!dbConfig\.databaseUrl;/);
    expect(wizard).toMatch(/const updated = hasUrl/);
  });

  it('both adapters implement hasCompany and the interface declares it', () => {
    expect(pgAdapter).toMatch(/hasCompany/);
    expect(liteAdapter).toMatch(/async hasCompany\(\)/);
    expect(types).toMatch(/hasCompany\?\s*\(/);
  });
});

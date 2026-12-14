import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_PERMISSIONS } from '@/modules/auth/types';

/**
 * Permissions parity gate (2026-12-14 audit):
 *  1. The fallback role matrix exists in THREE copies (auth store,
 *     dbHandler, pglite seed SYSTEM_ROLES) and drifted silently before —
 *     they must stay identical per role.
 *  2. Every permission string actually enforced/checked in src+electron
 *     must exist in the catalogue — otherwise it is ungrantable (only
 *     super_admin/admin shortcuts pass), which is how settings.create,
 *     inventory.post etc. broke custom roles.
 *  3. Dead catalogue entries (pos.edit/pos.delete — no such actions)
 *     must not come back.
 */
const ROOT = process.cwd();
const ROLES = ['manager', 'accountant', 'sales_rep', 'viewer'] as const;

function quotedList(block: string): string[] {
  return [...block.matchAll(/'([\w.]+)'/g)].map((m) => m[1]).sort();
}

function fallbackFrom(path: string): Record<string, string[]> {
  const src = readFileSync(join(ROOT, path), 'utf8');
  const start = src.indexOf('FALLBACK_PERMISSIONS');
  const block = src.slice(start, src.indexOf('};', start));
  const out: Record<string, string[]> = {};
  for (const role of ROLES) {
    const m = block.match(new RegExp(`${role}:\\s*\\[([\\s\\S]*?)\\]`));
    expect(m, `${path} fallback for ${role}`).not.toBeNull();
    out[role] = quotedList(m![1]);
  }
  return out;
}

function seededFromPglite(): Record<string, string[]> {
  const src = readFileSync(join(ROOT, 'src/core/database/adapters/pgliteAdapter.ts'), 'utf8');
  const out: Record<string, string[]> = {};
  for (const role of ROLES) {
    const m = src.match(new RegExp(`name: '${role}'[\\s\\S]*?permissions: \\[([\\s\\S]*?)\\]`));
    expect(m, `SYSTEM_ROLES entry for ${role}`).not.toBeNull();
    out[role] = quotedList(m![1]);
  }
  return out;
}

describe('fallback role matrix parity (store vs main process vs PGlite seed)', () => {
  const storeFallback = () => fallbackFrom('src/modules/auth/store.ts');
  const handlerFallback = () => fallbackFrom('electron/dbHandler.js');

  it('auth store and dbHandler fallbacks are identical per role', () => {
    expect(handlerFallback()).toEqual(storeFallback());
  });

  it('seeded SYSTEM_ROLES match the fallback matrix per role', () => {
    expect(seededFromPglite()).toEqual(storeFallback());
  });

  it('every fallback permission exists in the catalogue', () => {
    const cat = new Set(ALL_PERMISSIONS);
    for (const [role, perms] of Object.entries(storeFallback())) {
      for (const p of perms) expect(cat.has(p as never), `${role} fallback: ${p}`).toBe(true);
    }
  });
});

function* walk(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', 'dist'].includes(e.name)) continue;
      yield* walk(p);
    } else if (/\.(ts|tsx|js|cjs)$/.test(e.name) && !/\.test\./.test(e.name)) {
      yield p;
    }
  }
}

describe('permission catalogue completeness', () => {
  it('every enforced/checked permission literal exists in ALL_PERMISSIONS', () => {
    const cat = new Set<string>(ALL_PERMISSIONS);
    const used = new Map<string, string>();
    const note = (perm: string, file: string) => { if (!used.has(perm)) used.set(perm, file); };
    for (const dir of ['src', 'electron']) {
      for (const file of walk(join(ROOT, dir))) {
        const src = readFileSync(file, 'utf8');
        const rel = file.replace(ROOT + '\\', '').replace(ROOT + '/', '');
        for (const m of src.matchAll(/permission:\s*'([\w.]+)'/g)) note(m[1], rel);
        for (const m of src.matchAll(/hasPermission\([^)]*?'([\w.]+)'/g)) note(m[1], rel);
        for (const m of src.matchAll(/hasAnyPermission\([^)]*?'([\w.]+)'/g)) note(m[1], rel);
        for (const m of src.matchAll(/usePermission\('([\w.]+)'\)\)/g)) note(m[1], rel);
        for (const m of src.matchAll(/usePermission\('([\w.]+)'\)/g)) note(m[1], rel);
        for (const m of src.matchAll(/<Can[^>]*action="(\w+)"[^>]*module="(\w+)"/g)) note(`${m[2]}.${m[1]}`, rel);
        for (const m of src.matchAll(/<Can[^>]*module="(\w+)"[^>]*action="(\w+)"/g)) note(`${m[1]}.${m[2]}`, rel);
      }
    }
    const ungrantable = [...used.entries()].filter(([p]) => !cat.has(p));
    expect(ungrantable, `ungrantable permissions: ${JSON.stringify(ungrantable)}`).toEqual([]);
  });

  it('dead pos.edit/pos.delete stay out of the catalogue', () => {
    expect(ALL_PERMISSIONS).not.toContain('pos.edit' as never);
    expect(ALL_PERMISSIONS).not.toContain('pos.delete' as never);
  });

  it('backend user/role/audit gates use their dedicated permissions', () => {
    const handler = readFileSync(join(ROOT, 'electron/dbHandler.js'), 'utf8');
    expect(handler).toContain("hasAnyPermission(session, ['settings.users', 'settings.edit'])");
    expect(handler).toContain("hasAnyPermission(session, ['settings.roles', 'settings.edit'])");
    expect(handler).toContain("hasAnyPermission(session, ['settings.audit_log', 'settings.edit'])");
    // Vault mutations carry the mutate gate (settings.edit for live sessions)
    expect(handler).toContain("{ mutate: true }");
    // Switch-user impersonation is security-audited
    expect(handler).toContain("action: 'auth:switch-user'");
  });
});

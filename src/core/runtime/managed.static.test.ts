import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync, existsSync } from 'fs';
import { join } from 'path';

/**
 * Static gate for managed hosting (docs_dev/vercel-platform/APP-CHANGES.md).
 *
 * These are the non-negotiable invariants of the managed mode. They are
 * asserted against source text because they are about what MUST NOT appear
 * in the browser bundle or in a managed request — a behavioural test can
 * only prove the happy path, not the absence of a leak.
 *
 *  R1  Managed mode is opt-in on the server (APP_MODE=managed) only.
 *  R3  The browser never holds or sends a database URL in managed mode.
 *  R5  Server-only secrets never reach `src/` (the Vite client bundle).
 *  R6  The internal platform contract is called server-side only.
 *  R7  `/api/runtime-config` never exposes dbUrl or tokens.
 *  R8  The relay rejects client databaseUrl and platform-owned actions.
 *  R9  Managed JEV never falls back to a direct SDK call with a client key.
 *  R10 Handoff token is captured before routing, stripped from the URL.
 */
const root = process.cwd();
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

/** Source lines with comment-only lines removed (keeps code, drops prose). */
function codeLines(src: string): string[] {
  return src
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('*/'));
    });
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(join(root, dir))) {
    const rel = `${dir}/${entry}`;
    if (statSync(join(root, rel)).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      walk(rel, out);
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\.(ts|tsx)$/.test(entry)) {
      out.push(rel);
    }
  }
  return out;
}

const SRC_FILES = walk('src');
const CLIENT_CODE = SRC_FILES.map((f) => ({ file: f, code: codeLines(read(f)).join('\n') }));

/** Server-only secrets: must never be referenced by browser code. */
const SERVER_ONLY_SECRETS = [
  'PLATFORM_SERVICE_TOKEN',
  'PLATFORM_SIGNING_SECRET',
  'JEV_PLATFORM_KEY',
  'VERCEL_TOKEN',
  'AI_GATEWAY_API_KEY',
  'VERCEL_OIDC_TOKEN',
  'PLATFORM_URL',
  'MANAGED_BASE_DOMAIN',
];

describe('managed static gate — client never touches server secrets', () => {
  it('no server-only secret is referenced in src/ (outside comments/tests)', () => {
    const hits: string[] = [];
    for (const { file, code } of CLIENT_CODE) {
      for (const name of SERVER_ONLY_SECRETS) {
        if (code.includes(name)) hits.push(`${file}: ${name}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('no VITE_ variable exposes a server secret', () => {
    const forbidden = /VITE_[A-Z0-9_]*(SERVICE_TOKEN|SIGNING_SECRET|PLATFORM_KEY|VERCEL_TOKEN|OIDC|AI_GATEWAY|DATABASE_URL)/;
    const hits: string[] = [];
    for (const { file, code } of CLIENT_CODE) {
      const matches = code.match(/VITE_[A-Z0-9_]+/g) || [];
      for (const m of matches) if (forbidden.test(m)) hits.push(`${file}: ${m}`);
    }
    expect(hits).toEqual([]);
  });

  it('the only VITE_* API key (self-hosted JEV) is read after the managed branch returns', () => {
    const jevConfig = read('src/modules/ai/jev/jevConfig.ts');
    const managedIdx = jevConfig.indexOf('if (isManaged())');
    const viteKeyIdx = jevConfig.indexOf('VITE_TYPESAFE_API_KEY');
    expect(managedIdx).toBeGreaterThan(-1);
    expect(viteKeyIdx).toBeGreaterThan(managedIdx);
  });

  it('the internal platform contract (/internal/*) is never called from browser code', () => {
    const hits = CLIENT_CODE.filter(({ code }) => code.includes('/internal/')).map(({ file }) => file);
    expect(hits).toEqual([]);
  });
});

describe('managed static gate — browser never sends a database URL', () => {
  const relayClient = read('src/core/database/relayClient.ts');

  it('relayLogin omits databaseUrl in managed mode', () => {
    expect(relayClient).toMatch(/if \(!managed && databaseUrl\) payload\.databaseUrl = databaseUrl;/);
    expect(relayClient).toMatch(/X-Maghz-Mode/);
  });

  it('relayCall strips databaseUrl in managed mode', () => {
    expect(relayClient).toMatch(/if \(managed\) delete body\.databaseUrl;/);
  });

  it('handoff exchange posts only the token (never a database URL)', () => {
    const handoff = read('src/modules/auth/handoff.ts');
    expect(handoff).toMatch(/body: JSON\.stringify\(\{ token \}\)/);
    expect(handoff).not.toContain('databaseUrl');
  });
});

describe('managed static gate — server owns the secrets', () => {
  it('managed config reads process.env and validates fail-closed', () => {
    const config = read('api/_lib/managed/config.js');
    expect(config).toMatch(/APP_MODE/);
    expect(config).toMatch(/platformUrl.*serviceToken.*baseDomain|serviceToken/);
    expect(config).toMatch(/misconfigured/);
    expect(config).not.toContain('import.meta.env');
  });

  it('platform client signs every request with HMAC-SHA256', () => {
    const client = read('api/_lib/managed/platformClient.js');
    expect(client).toMatch(/createHmac\('sha256'/);
    expect(client).toMatch(/x-maghz-signature/);
    expect(client).toMatch(/x-maghz-timestamp/);
    expect(client).not.toContain('import.meta.env');
  });

  it('AI gateway token stays server-side (OIDC or platform key)', () => {
    const gw = read('api/_lib/managed/aiGateway.js');
    expect(gw).toMatch(/VERCEL_OIDC_TOKEN/);
    expect(gw).toMatch(/AI_GATEWAY_API_KEY/);
  });

  it('managed JEV swaps the relay JWT for JEV_PLATFORM_KEY on the server only', () => {
    const jev = read('api/jev-systemone.ts');
    expect(jev).toMatch(/JEV_PLATFORM_KEY/);
    expect(jev).toMatch(/product:\s*'jev'/);
  });

  it('vercel.json declares the managed endpoints (handoff + AI proxy + runtime-config)', () => {
    const vercel = JSON.parse(read('vercel.json')) as { functions?: Record<string, unknown> };
    const fns = Object.keys(vercel.functions || {});
    expect(fns).toEqual(expect.arrayContaining([
      'api/db.ts',
      'api/runtime-config.ts',
      'api/ai/chat/completions.ts',
      'api/jev-systemone.ts',
      'api/auth/handoff.ts',
      'api/jobs.ts',
    ]));
  });
});

describe('managed static gate — runtime-config never leaks dbUrl', () => {
  it('/api/runtime-config projects publicRuntimeContext only, with no-store', () => {
    const handler = read('api/runtime-config.ts');
    expect(handler).toMatch(/publicRuntimeContext\(ctx\)/);
    expect(handler).toMatch(/no-store/);
    expect(handler).not.toMatch(/\.dbUrl/);
  });

  it('publicRuntimeContext never includes dbUrl', () => {
    const resolver = read('api/_lib/managed/tenantResolver.js');
    const start = resolver.indexOf('export function publicRuntimeContext');
    expect(start).toBeGreaterThan(-1);
    const nextExport = resolver.indexOf('export ', start + 10);
    const body = resolver.slice(start, nextExport === -1 ? undefined : nextExport);
    expect(body).not.toContain('dbUrl');
    expect(body).toMatch(/mode:\s*'managed'/);
  });
});

describe('managed static gate — relay rejects client URLs and platform-owned actions', () => {
  const relay = read('api/_lib/relayHandler.js');

  it('rejects a client-supplied databaseUrl in managed mode', () => {
    expect(relay).toMatch(/managed-client-url-forbidden/);
  });

  it('overrides databaseUrl with the Host-resolved tenant URL', () => {
    expect(relay).toMatch(/databaseUrl:\s*resolved\.dbUrl/);
  });

  it('blocks migrate and bootstrap-users in managed mode', () => {
    expect(relay).toMatch(/managed-forbidden/);
    expect(relay).toMatch(/migrate/);
    expect(relay).toMatch(/bootstrap-users/);
  });

  it('enforces plan limits (users/companies) server-side in managed mode', () => {
    expect(relay).toMatch(/managedLimitError/);
    expect(relay).toMatch(/planLimitChecks/);
    const limits = read('api/_lib/managed/limits.js');
    expect(limits).toMatch(/plan-limit-reached/);
    expect(limits).toMatch(/LIMIT_RESOURCES/);
  });

  it('background jobs are gated by features.sandboxJobs and limits.sandboxMinutes', () => {
    const jobs = read('api/_lib/managed/jobs.js');
    expect(jobs).toMatch(/features\.sandboxJobs === true/);
    expect(jobs).toMatch(/limits\.sandboxMinutes/);
    expect(jobs).toMatch(/sandbox-disabled/);
    expect(jobs).toMatch(/tenantId: auth\.ctx\.tenant\.id/);
  });

  it('the in-app jobs UI is opt-in by plan and uses only the browser jobs client', () => {
    const hosting = read('src/modules/settings/components/HostingPage.tsx');
    expect(hosting).toMatch(/features\?\.sandboxJobs === true && <ManagedJobsCard/);
    const card = read('src/modules/settings/components/ManagedJobsCard.tsx');
    expect(card).toMatch(/from '@\/core\/runtime\/jobsClient'/);
    expect(card).toMatch(/ctx\?\.features\?\.sandboxJobs !== true/);
    expect(card).not.toContain('/api/jobs');
    expect(card).not.toContain('/internal/');
  });

  it('managed runtime is only wired when enabled (self-hosted untouched)', () => {
    const db = read('api/db.ts');
    expect(db).toMatch(/runtime\.enabled \? runtime : null/);
  });
});

describe('managed static gate — JEV never falls back to the direct SDK in managed mode', () => {
  const jevClient = read('src/modules/ai/jev/jevClient.ts');
  const jevConfig = read('src/modules/ai/jev/jevConfig.ts');

  it('jevConfig derives managed config from runtime features + relay JWT', () => {
    expect(jevConfig).toMatch(/if \(isManaged\(\)\)/);
    expect(jevConfig).toMatch(/features\.jev === true/);
    expect(jevConfig).toMatch(/getRelayToken\(\)/);
    expect(jevConfig).toMatch(/managed-locked/);
  });

  it('jevClient sends X-Maghz-Mode: managed and returns null instead of falling through', () => {
    expect(jevClient).toMatch(/'X-Maghz-Mode': 'managed'/);
    expect(jevClient).toMatch(/if \(managed\) return null;/);
  });

  it('keyOverride is ignored in managed mode', () => {
    expect(jevClient).toMatch(/managed \? undefined : opts\?\.keyOverride/);
  });
});

describe('managed static gate — handoff SSO token hygiene', () => {
  const handoff = read('src/modules/auth/handoff.ts');
  const main = read('src/main.tsx');

  it('captures the token at module load, before React renders', () => {
    expect(handoff).toMatch(/^captureBootToken\(\);$/m);
    expect(main.indexOf("from './modules/auth/handoff'")).toBeLessThan(main.indexOf('createRoot(document'));
  });

  it('strips the token from the URL via history.replaceState', () => {
    expect(handoff).toMatch(/history\.replaceState/);
  });

  it('only exchanges a token in managed mode when the plan enables handoffSso', () => {
    expect(handoff).toMatch(/if \(!isManaged\(\)\) return \{ success: false, error: 'not-managed' \}/);
    expect(handoff).toMatch(/features\.handoffSso !== true/);
  });

  it('server handler verifies the token against the platform and binds it to the Host tenant', () => {
    const handler = read('api/_lib/managed/handoff.js');
    expect(handler).toMatch(/verifyHandoff\(token\)/);
    expect(handler).toMatch(/tokenTenantId !== ctx\.tenant\.id/);
    expect(handler).toMatch(/issueRelayToken/);
  });
});

describe('managed static gate — files exist where expected', () => {
  it('all managed server modules and handlers are present', () => {
    for (const rel of [
      'api/_lib/managed/config.js',
      'api/_lib/managed/platformClient.js',
      'api/_lib/managed/tenantResolver.js',
      'api/_lib/managed/runtime.js',
      'api/_lib/managed/aiGateway.js',
      'api/_lib/managed/aiProxy.js',
      'api/_lib/managed/handoff.js',
      'api/_lib/managed/limits.js',
      'api/_lib/managed/jobs.js',
      'api/runtime-config.ts',
      'api/health.ts',
      'api/auth/handoff.ts',
      'api/jobs.ts',
      'api/ai/chat/completions.ts',
      'api/ai/models.ts',
    ]) {
      expect(existsSync(join(root, rel)), rel).toBe(true);
    }
  });
});

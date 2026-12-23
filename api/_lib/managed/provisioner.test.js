import { describe, it, expect, vi } from 'vitest';
import { createControlPlane } from '../../../docs_dev/vercel-platform/control-plane/controlPlane.mjs';
import { createProvisioner, validateSlug, redactDatabaseUrl } from '../../../docs_dev/vercel-platform/control-plane/provisioner.mjs';

const BASE_DOMAIN = 'maghz.local';
const PLATFORM = {
  baseDomain: BASE_DOMAIN,
  platformUrl: 'https://platform.maghz.local',
  serviceToken: 'prov-service-token-0123456789',
  relaySecret: 'prov-relay-secret-0123456789abcdef',
};

function makePlane() {
  return createControlPlane({
    tenants: [],
    serviceToken: 'prov-service-token-0123456789',
    signingSecret: 'prov-signing-secret-0123456789',
    baseDomain: BASE_DOMAIN,
  });
}

function makeNeon() {
  const projects = new Map();
  let seq = 0;
  const neon = {
    projects,
    findProjectByName: vi.fn(async (name) => (projects.has(name) ? { ...projects.get(name) } : null)),
    createProject: vi.fn(async ({ name, region }) => {
      const made = {
        id: `neon_${++seq}`,
        name,
        region,
        databaseUrl: `postgres://app:supersecret@ep-${seq}.neon.tech/${name}`,
      };
      projects.set(name, made);
      return { ...made };
    }),
    deleteProject: vi.fn(async (id) => {
      for (const [name, p] of projects) if (p.id === id) projects.delete(name);
    }),
  };
  return neon;
}

function makeVercel({ deployStates = ['BUILDING', 'READY'] } = {}) {
  const projects = new Map();
  const deployments = new Map();
  let seq = 0;
  const vercel = {
    projects,
    deployments,
    envs: [],
    domains: [],
    budgets: [],
    findProjectByName: vi.fn(async (name) => (projects.has(name) ? { ...projects.get(name) } : null)),
    createProject: vi.fn(async ({ name, framework }) => {
      const made = { id: `prj_${++seq}`, name, framework };
      projects.set(name, made);
      return { ...made };
    }),
    setEnv: vi.fn(async (projectId, item) => {
      vercel.envs.push({ projectId, ...item });
    }),
    addDomain: vi.fn(async (projectId, domain) => {
      vercel.domains.push({ projectId, domain });
      return { name: domain, verified: true };
    }),
    createDeployment: vi.fn(async ({ projectId, target }) => {
      const id = `dpl_${++seq}`;
      const state = { id, projectId, target, readyState: deployStates[0], polls: 0 };
      deployments.set(id, state);
      return { id, projectId, target, readyState: state.readyState };
    }),
    getDeployment: vi.fn(async (id) => {
      const state = deployments.get(id);
      state.polls += 1;
      state.readyState = deployStates[Math.min(state.polls, deployStates.length - 1)];
      return { id, readyState: state.readyState };
    }),
    setAiBudget: vi.fn(async (payload) => {
      vercel.budgets.push(payload);
    }),
    deleteProject: vi.fn(async (id) => {
      for (const [name, p] of projects) if (p.id === id) projects.delete(name);
    }),
  };
  return vercel;
}

function setup({ plane = makePlane(), neon = makeNeon(), vercel = makeVercel(), migrate, notify, clock = { t: 1_700_000_000_000 } } = {}) {
  const migrateMock = migrate || vi.fn(async () => {});
  const notifyMock = notify || vi.fn(async () => {});
  const provisioner = createProvisioner({
    plane,
    neon,
    vercel,
    migrate: migrateMock,
    notify: notifyMock,
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; },
    deployPollMs: 2000,
    deployTimeoutMs: 60_000,
    newTenantId: (() => { let n = 0; return () => `ten_test_${++n}`; })(),
    ...PLATFORM,
  });
  return { plane, neon, vercel, migrate: migrateMock, notify: notifyMock, provisioner, clock };
}

const STARTER = {
  id: 'starter',
  name: 'Starter',
  dedicated: false,
  aiAllowanceUsd: 5,
  features: { ai: true, jev: true, handoffSso: true, resetData: false, sandboxJobs: false },
  limits: { users: 5, companies: 1, maxTokensPerRequest: 2048 },
  ai: { models: ['openai/gpt-4o-mini'], defaultModel: 'openai/gpt-4o-mini' },
};

const BUSINESS = {
  id: 'business',
  name: 'Business',
  dedicated: true,
  aiAllowanceUsd: 50,
  features: { ai: true, jev: true, handoffSso: true, resetData: true, sandboxJobs: true },
  limits: { users: 50, companies: 10, maxTokensPerRequest: 8192, sandboxMinutes: 60 },
  ai: { models: ['openai/gpt-4o-mini', 'anthropic/claude-3-5-haiku'], defaultModel: 'openai/gpt-4o-mini' },
};

describe('provisioner — slug validation', () => {
  it('accepts lowercase slugs and normalizes case', () => {
    expect(validateSlug('Acme')).toEqual({ ok: true, slug: 'acme' });
    expect(validateSlug('acme-trading-2')).toEqual({ ok: true, slug: 'acme-trading-2' });
  });

  it('rejects empty, malformed and reserved slugs', () => {
    expect(validateSlug('')).toMatchObject({ ok: false });
    expect(validateSlug('ab')).toMatchObject({ ok: false });
    expect(validateSlug('Bad_Slug')).toMatchObject({ ok: false });
    expect(validateSlug('-acme')).toMatchObject({ ok: false });
    expect(validateSlug('admin')).toMatchObject({ ok: false, error: expect.stringMatching(/reserved/) });
    expect(validateSlug('api')).toMatchObject({ ok: false });
  });

  it('redacts credentials in database URLs', () => {
    expect(redactDatabaseUrl('postgres://app:supersecret@ep-1.neon.tech/db')).toBe('postgres://***@ep-1.neon.tech/db');
  });
});

describe('provisioner — shared plan (database + registration only)', () => {
  it('creates the database, runs migrations, activates the tenant and resolves it by Host', async () => {
    const { plane, neon, vercel, migrate, notify, provisioner } = setup();
    const result = await provisioner.provisionTenant({
      slug: 'Acme',
      companyName: 'Acme Trading',
      adminEmail: 'owner@acme.test',
      plan: STARTER,
    });

    expect(result.ok).toBe(true);
    expect(result.tenant).toMatchObject({
      slug: 'acme',
      name: 'Acme Trading',
      status: 'active',
      plan: { id: 'starter', name: 'Starter', dedicated: false },
      limits: STARTER.limits,
      features: STARTER.features,
    });
    expect(result.run.steps.map((s) => s.name)).toEqual(['neon-database', 'migrate', 'activate', 'notify']);
    expect(result.run.steps.every((s) => s.status === 'ok')).toBe(true);

    // Database created once, migrations ran against it, Vercel untouched.
    expect(neon.createProject).toHaveBeenCalledTimes(1);
    expect(neon.createProject).toHaveBeenCalledWith({ name: 'maghz-acme', region: 'fra1' });
    expect(migrate).toHaveBeenCalledTimes(1);
    expect(migrate.mock.calls[0][0]).toMatchObject({
      tenantId: result.tenant.id,
      slug: 'acme',
      adminEmail: 'owner@acme.test',
      companyName: 'Acme Trading',
    });
    expect(vercel.createProject).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);

    // The runtime can resolve it from Host immediately, with a working wallet.
    const resolved = plane.findTenantByHost('acme.maghz.local');
    expect(resolved.id).toBe(result.tenant.id);
    expect(resolved.dbUrl).toMatch(/^postgres:\/\/app:/);
    expect(plane.inspect().wallets[result.tenant.id]).toMatchObject({ allowanceUsd: 5, usedUsd: 0 });

    // Run details never leak the database password.
    expect(JSON.stringify(result.run)).not.toContain('supersecret');
    expect(result.run.steps.find((s) => s.name === 'migrate').detail.databaseUrl).toBe('postgres://***@ep-1.neon.tech/maghz-acme');
  });
});

describe('provisioner — dedicated plan (Vercel project + env + domain + deploy + budget)', () => {
  it('provisions every step in order and registers the custom domain', async () => {
    const { plane, neon, vercel, provisioner } = setup();
    const result = await provisioner.provisionTenant({
      slug: 'biz',
      companyName: 'Biz Corp',
      adminEmail: 'owner@biz.test',
      plan: BUSINESS,
    });

    expect(result.ok).toBe(true);
    expect(result.tenant.status).toBe('active');
    expect(result.run.steps.map((s) => s.name)).toEqual([
      'neon-database', 'migrate', 'vercel-project', 'vercel-env', 'vercel-domain', 'deploy', 'ai-budget', 'activate', 'notify',
    ]);

    expect(vercel.createProject).toHaveBeenCalledWith({ name: 'maghz-biz', framework: 'vite' });
    const keys = vercel.envs.map((e) => e.key);
    expect(keys).toEqual([
      'APP_MODE', 'PLATFORM_URL', 'PLATFORM_SERVICE_TOKEN', 'MANAGED_BASE_DOMAIN',
      'MAGHZ_RELAY_SECRET', 'TENANT_ID', 'TENANT_SLUG',
    ]);
    // Managed runtime never receives a DATABASE_URL — it resolves it from the platform.
    expect(keys).not.toContain('DATABASE_URL');
    expect(vercel.envs.find((e) => e.key === 'APP_MODE').value).toBe('managed');
    expect(vercel.envs.find((e) => e.key === 'PLATFORM_SERVICE_TOKEN')).toMatchObject({ type: 'sensitive', value: PLATFORM.serviceToken });
    expect(vercel.envs.find((e) => e.key === 'MAGHZ_RELAY_SECRET')).toMatchObject({ type: 'sensitive' });
    expect(vercel.envs.find((e) => e.key === 'TENANT_ID').value).toBe(result.tenant.id);

    expect(vercel.domains).toEqual([{ projectId: 'prj_1', domain: 'biz.maghz.local' }]);
    expect(vercel.budgets).toEqual([{ projectId: 'prj_1', limitUsd: 50, refreshPeriod: 'monthly' }]);

    // Domain registered on the control plane → Host lookup finds the tenant.
    expect(result.tenant.domains).toEqual(['biz.maghz.local']);
    expect(plane.findTenantByHost('biz.maghz.local').id).toBe(result.tenant.id);

    // Secrets must not appear in run details.
    const serialized = JSON.stringify(result.run);
    expect(serialized).not.toContain(PLATFORM.serviceToken);
    expect(serialized).not.toContain(PLATFORM.relaySecret);
    expect(serialized).not.toContain('supersecret');
  });

  it('rejects dedicated plans when platform configuration is missing (no adapters called)', async () => {
    const plane = makePlane();
    const neon = makeNeon();
    const vercel = makeVercel();
    const provisioner = createProvisioner({ plane, neon, vercel, migrate: vi.fn(), baseDomain: '', platformUrl: '', serviceToken: '', relaySecret: '' });
    const result = await provisioner.provisionTenant({ slug: 'biz', plan: BUSINESS });
    expect(result.ok).toBe(false);
    expect(result.state).toBe('rejected');
    expect(result.error).toMatch(/dedicated plans require/);
    expect(neon.createProject).not.toHaveBeenCalled();
    expect(vercel.createProject).not.toHaveBeenCalled();
  });

  it('resumes idempotently: existing Neon/Vercel projects are reused, not recreated', async () => {
    const { neon, vercel, provisioner } = setup();
    neon.projects.set('maghz-resume', { id: 'neon_existing', name: 'maghz-resume', databaseUrl: 'postgres://app:pw@ep-old.neon.tech/maghz-resume' });
    vercel.projects.set('maghz-resume', { id: 'prj_existing', name: 'maghz-resume' });

    const result = await provisioner.provisionTenant({ slug: 'resume', plan: BUSINESS });
    expect(result.ok).toBe(true);
    expect(neon.createProject).not.toHaveBeenCalled();
    expect(vercel.createProject).not.toHaveBeenCalled();
    expect(result.run.steps.find((s) => s.name === 'neon-database').detail).toMatchObject({ id: 'neon_existing', reused: true });
    expect(result.run.steps.find((s) => s.name === 'vercel-project').detail).toMatchObject({ id: 'prj_existing', reused: true });
    // Env/domain/deploy still converge on the existing project.
    expect(vercel.envs.every((e) => e.projectId === 'prj_existing')).toBe(true);
    expect(result.tenant.dbUrl).toBe('postgres://app:pw@ep-old.neon.tech/maghz-resume');
  });

  it('returns alreadyActive for an active tenant without touching adapters', async () => {
    const { neon, vercel, migrate, provisioner } = setup();
    const first = await provisioner.provisionTenant({ slug: 'steady', plan: STARTER });
    expect(first.ok).toBe(true);
    neon.createProject.mockClear();
    migrate.mockClear();
    vercel.createProject.mockClear();

    const second = await provisioner.provisionTenant({ slug: 'steady', plan: STARTER });
    expect(second.ok).toBe(true);
    expect(second.alreadyActive).toBe(true);
    expect(second.tenant.id).toBe(first.tenant.id);
    expect(neon.createProject).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
  });
});

describe('provisioner — failure compensation and resume', () => {
  it('compensates a failed deploy: deletes the new Vercel + Neon projects and marks the tenant failed', async () => {
    const vercel = makeVercel({ deployStates: ['ERROR'] });
    const { plane, neon, provisioner } = setup({ vercel });
    const result = await provisioner.provisionTenant({ slug: 'broken', plan: BUSINESS });

    expect(result.ok).toBe(false);
    expect(result.state).toBe('failed');
    expect(result.error).toMatchObject({ step: 'deploy' });
    expect(result.tenant.status).toBe('failed');
    expect(result.run.compensation).toEqual([
      { name: 'delete-vercel-project', status: 'ok' },
      { name: 'delete-neon-project', status: 'ok' },
    ]);
    expect(vercel.deleteProject).toHaveBeenCalledWith('prj_1');
    expect(neon.deleteProject).toHaveBeenCalledWith('neon_1');
    // Nothing left behind in the fakes.
    expect(neon.projects.size).toBe(0);
    expect(vercel.projects.size).toBe(0);
    // The failed tenant still occupies its slug so a retry resumes it.
    expect(plane.findTenantBySlug('broken').status).toBe('failed');
  });

  it('resumes a failed tenant with the same tenant id and activates it', async () => {
    const plane = makePlane();
    const failingVercel = makeVercel({ deployStates: ['ERROR'] });
    const first = setup({ plane, vercel: failingVercel }).provisioner;
    const failed = await first.provisionTenant({ slug: 'retry', companyName: 'Retry Co', plan: BUSINESS });
    expect(failed.ok).toBe(false);

    const workingVercel = makeVercel();
    const second = setup({ plane, vercel: workingVercel }).provisioner;
    const resumed = await second.provisionTenant({ slug: 'retry', companyName: 'Retry Co', plan: BUSINESS });
    expect(resumed.ok).toBe(true);
    expect(resumed.tenant.id).toBe(failed.tenant.id);
    expect(resumed.tenant.status).toBe('active');
    expect(workingVercel.createProject).toHaveBeenCalledTimes(1);
  });

  it('compensates the Neon project when migrations fail (Vercel never touched)', async () => {
    const migrate = vi.fn(async () => { throw new Error('migration 0031 failed'); });
    const { neon, vercel, provisioner } = setup({ migrate });
    const result = await provisioner.provisionTenant({ slug: 'migfail', plan: BUSINESS });

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ step: 'migrate', message: 'migration 0031 failed' });
    expect(neon.deleteProject).toHaveBeenCalledWith('neon_1');
    expect(vercel.createProject).not.toHaveBeenCalled();
    expect(result.run.compensation).toEqual([{ name: 'delete-neon-project', status: 'ok' }]);
  });

  it('times out a deployment that never becomes READY and compensates', async () => {
    const vercel = makeVercel({ deployStates: ['BUILDING'] });
    const { neon, provisioner } = setup({ vercel });
    const result = await provisioner.provisionTenant({ slug: 'slow', plan: BUSINESS });

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ step: 'deploy', message: 'deployment timed out' });
    expect(vercel.getDeployment.mock.calls.length).toBeGreaterThan(0);
    expect(vercel.deleteProject).toHaveBeenCalledTimes(1);
    expect(neon.deleteProject).toHaveBeenCalledTimes(1);
  });
});

describe('provisioner — concurrency', () => {
  it('two concurrent provisions of the same slug share one run', async () => {
    const { neon, provisioner } = setup();
    const [a, b] = await Promise.all([
      provisioner.provisionTenant({ slug: 'same', plan: STARTER }),
      provisioner.provisionTenant({ slug: 'same', plan: STARTER }),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(b.tenant.id).toBe(a.tenant.id);
    expect(neon.createProject).toHaveBeenCalledTimes(1);
    expect(provisioner.listRuns()).toHaveLength(1);
  });
});

import { describe, it, expect, vi } from 'vitest';
import { createNeonAdapter, createVercelAdapter } from '../../../docs_dev/vercel-platform/control-plane/adapters.mjs';
import { createControlPlane } from '../../../docs_dev/vercel-platform/control-plane/controlPlane.mjs';
import { createProvisioner } from '../../../docs_dev/vercel-platform/control-plane/provisioner.mjs';

/**
 * Fake HTTP transport: routes are matched by method + pathname (or predicate)
 * and return canned JSON; every request is recorded for assertions.
 */
function makeRouter(routes) {
  const calls = [];
  const fetchImpl = vi.fn(async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
    calls.push({
      method,
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams.entries()),
      headers: init.headers,
      body,
    });
    const route = routes.find((r) => {
      if (r.method && r.method !== method) return false;
      return typeof r.match === 'function' ? r.match(parsed) : r.match === parsed.pathname;
    });
    if (!route) throw new Error(`unexpected ${method} ${parsed.pathname}`);
    const out = typeof route.reply === 'function' ? route.reply({ url: parsed, body, init }) : route.reply;
    return {
      ok: out.status >= 200 && out.status < 300,
      status: out.status,
      text: async () => JSON.stringify(out.body ?? {}),
    };
  });
  return { fetchImpl, calls };
}

const NEON = 'https://console.neon.tech/api/v2';
const VERCEL = 'https://api.vercel.com';

describe('Neon adapter', () => {
  it('creates a project, waits for its operations, and returns the connection URI', async () => {
    let polls = 0;
    const { fetchImpl, calls } = makeRouter([
      {
        method: 'POST',
        match: '/api/v2/projects',
        reply: {
          status: 201,
          body: {
            project: { id: 'proj_1', name: 'maghz-acme' },
            connection_uris: [{ connection_uri: 'postgres://app:pw@ep-1.neon.tech/maghz-acme' }],
            operations: [{ id: 'op_1' }],
          },
        },
      },
      {
        method: 'GET',
        match: '/api/v2/operations/op_1',
        reply: () => ({ status: 200, body: { operation: { id: 'op_1', status: ++polls < 2 ? 'running' : 'finished' } } }),
      },
    ]);
    const neon = createNeonAdapter({ apiKey: 'neon-key', fetchImpl, sleep: async () => {} });

    const project = await neon.createProject({ name: 'maghz-acme', region: 'aws-us-east-2' });
    expect(project).toEqual({ id: 'proj_1', name: 'maghz-acme', databaseUrl: 'postgres://app:pw@ep-1.neon.tech/maghz-acme' });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/v2/projects',
      'GET /api/v2/operations/op_1',
      'GET /api/v2/operations/op_1',
    ]);
    expect(calls[0].headers.authorization).toBe('Bearer neon-key');
    expect(calls[0].body).toEqual({ project: { name: 'maghz-acme', region_id: 'aws-us-east-2', pg_version: 17 } });
  });

  it('defaults the region, passes org_id when configured, and throws on failed operations', async () => {
    const { fetchImpl, calls } = makeRouter([
      {
        method: 'POST',
        match: '/api/v2/projects',
        reply: { status: 201, body: { project: { id: 'proj_2' }, connection_uris: [{ connection_uri: 'postgres://x' }], operations: [] } },
      },
    ]);
    const neon = createNeonAdapter({ apiKey: 'k', fetchImpl, orgId: 'org_1' });
    await neon.createProject({ name: 'maghz-b' });
    expect(calls[0].body.project).toMatchObject({ region_id: 'aws-eu-central-1', pg_version: 17, org_id: 'org_1' });

    const failing = makeRouter([
      {
        method: 'POST',
        match: '/api/v2/projects',
        reply: { status: 201, body: { project: { id: 'proj_3' }, connection_uris: [{ connection_uri: 'postgres://x' }], operations: [{ id: 'op_9' }] } },
      },
      { method: 'GET', match: '/api/v2/operations/op_9', reply: { status: 200, body: { operation: { id: 'op_9', status: 'failed' } } } },
    ]);
    const neon2 = createNeonAdapter({ apiKey: 'k', fetchImpl: failing.fetchImpl });
    await expect(neon2.createProject({ name: 'maghz-c' })).rejects.toThrow(/operation op_9 failed/);
  });

  it('rejects a create response without a connection URI and maps provider errors', async () => {
    const noUri = makeRouter([
      { method: 'POST', match: '/api/v2/projects', reply: { status: 201, body: { project: { id: 'proj_x' }, connection_uris: [] } } },
    ]);
    await expect(createNeonAdapter({ apiKey: 'k', fetchImpl: noUri.fetchImpl }).createProject({ name: 'x' }))
      .rejects.toThrow(/no project id or connection URI/);

    const badRegion = makeRouter([
      { method: 'POST', match: '/api/v2/projects', reply: { status: 422, body: { message: 'region not available' } } },
    ]);
    await expect(createNeonAdapter({ apiKey: 'k', fetchImpl: badRegion.fetchImpl }).createProject({ name: 'x' }))
      .rejects.toThrow(/create project failed \(422\): region not available/);
  });

  it('finds a project by exact name (ignoring partial matches) and deletes projects', async () => {
    const { fetchImpl, calls } = makeRouter([
      {
        method: 'GET',
        match: '/api/v2/projects',
        reply: { status: 200, body: { projects: [{ id: 'p_old', name: 'maghz-acme-old' }, { id: 'p1', name: 'maghz-acme' }] } },
      },
      { method: 'DELETE', match: '/api/v2/projects/p1', reply: { status: 200, body: { project: { id: 'p1' } } } },
      { method: 'DELETE', match: '/api/v2/projects/p_missing', reply: { status: 404, body: {} } },
    ]);
    const neon = createNeonAdapter({ apiKey: 'k', fetchImpl, orgId: 'org_1' });

    expect(await neon.findProjectByName('maghz-acme')).toEqual({ id: 'p1', name: 'maghz-acme' });
    expect(calls[0].query).toMatchObject({ search: 'maghz-acme', limit: '100', org_id: 'org_1' });

    await neon.deleteProject('p1');
    await expect(neon.deleteProject('p_missing')).resolves.toBeUndefined();
    expect(calls[1]).toMatchObject({ method: 'DELETE', path: '/api/v2/projects/p1' });
  });

  it('requires an API key', () => {
    expect(() => createNeonAdapter({})).toThrow(/requires apiKey/);
  });
});

describe('Vercel adapter', () => {
  it('finds, creates and deletes projects with teamId in the query string', async () => {
    let created = false;
    const { fetchImpl, calls } = makeRouter([
      {
        method: 'GET',
        match: '/v9/projects/maghz-acme',
        reply: () => (created
          ? { status: 200, body: { id: 'prj_1', name: 'maghz-acme' } }
          : { status: 404, body: { error: { code: 'not_found' } } }),
      },
      {
        method: 'POST',
        match: '/v11/projects',
        reply: () => { created = true; return { status: 200, body: { id: 'prj_1', name: 'maghz-acme' } }; },
      },
      { method: 'DELETE', match: '/v9/projects/prj_1', reply: { status: 204, body: {} } },
    ]);
    const vercel = createVercelAdapter({ token: 'v-token', teamId: 'team_1', fetchImpl });

    expect(await vercel.findProjectByName('maghz-acme')).toBeNull();
    expect(await vercel.createProject({ name: 'maghz-acme', framework: 'vite' })).toEqual({ id: 'prj_1', name: 'maghz-acme' });
    expect(await vercel.findProjectByName('maghz-acme')).toEqual({ id: 'prj_1', name: 'maghz-acme' });
    await vercel.deleteProject('prj_1');

    expect(calls[0]).toMatchObject({ method: 'GET', path: '/v9/projects/maghz-acme', query: { teamId: 'team_1' } });
    expect(calls[0].headers.authorization).toBe('Bearer v-token');
    expect(calls[1]).toMatchObject({
      method: 'POST',
      path: '/v11/projects',
      query: { teamId: 'team_1' },
      body: { name: 'maghz-acme', framework: 'vite', ssoProtection: null },
    });
    expect(calls[3]).toMatchObject({ method: 'DELETE', path: '/v9/projects/prj_1', query: { teamId: 'team_1' } });
  });

  it('omits teamId when not configured', async () => {
    const { fetchImpl, calls } = makeRouter([
      { method: 'GET', match: '/v9/projects/x', reply: { status: 404, body: {} } },
    ]);
    await createVercelAdapter({ token: 't', fetchImpl }).findProjectByName('x');
    expect(calls[0].query).toEqual({});
  });

  it('upserts env vars and surfaces partial failures', async () => {
    const ok = makeRouter([
      { method: 'POST', match: '/v10/projects/prj_1/env', reply: { status: 201, body: { created: { key: 'APP_MODE' }, failed: [] } } },
    ]);
    const vercel = createVercelAdapter({ token: 't', teamId: 'team_1', fetchImpl: ok.fetchImpl });
    await vercel.setEnv('prj_1', { key: 'APP_MODE', value: 'managed', type: 'plain', target: ['production'] });
    expect(ok.calls[0]).toMatchObject({
      method: 'POST',
      path: '/v10/projects/prj_1/env',
      query: { teamId: 'team_1', upsert: 'true' },
      body: { key: 'APP_MODE', value: 'managed', type: 'plain', target: ['production'] },
    });

    const partial = makeRouter([
      {
        method: 'POST',
        match: '/v10/projects/prj_1/env',
        reply: { status: 201, body: { failed: [{ error: { message: 'value too long' } }] } },
      },
    ]);
    await expect(
      createVercelAdapter({ token: 't', fetchImpl: partial.fetchImpl }).setEnv('prj_1', { key: 'K', value: 'v' }),
    ).rejects.toThrow(/set env K failed: value too long/);
  });

  it('adds domains, creates and polls deployments, sets AI budgets', async () => {
    const { fetchImpl, calls } = makeRouter([
      { method: 'POST', match: '/v10/projects/prj_1/domains', reply: { status: 200, body: { name: 'acme.maghz.app', verified: true } } },
      { method: 'POST', match: '/v13/deployments', reply: { status: 200, body: { id: 'dpl_1', readyState: 'BUILDING', url: 'maghz-acme.vercel.app' } } },
      { method: 'GET', match: '/v13/deployments/dpl_1', reply: { status: 200, body: { id: 'dpl_1', readyState: 'READY' } } },
      { method: 'PUT', match: '/ai-gateway/budgets', reply: { status: 200, body: { ok: true } } },
    ]);
    const vercel = createVercelAdapter({
      token: 't',
      teamId: 'team_1',
      fetchImpl,
      deploymentSpec: { gitSource: { type: 'github', repoId: 42, ref: 'main' } },
    });

    expect(await vercel.addDomain('prj_1', 'acme.maghz.app')).toEqual({ name: 'acme.maghz.app', verified: true });
    expect(calls[0].body).toEqual({ name: 'acme.maghz.app' });

    const dep = await vercel.createDeployment({ projectId: 'prj_1', name: 'maghz-acme', target: 'production' });
    expect(dep).toEqual({ id: 'dpl_1', readyState: 'BUILDING', url: 'maghz-acme.vercel.app' });
    expect(calls[1].body).toEqual({
      project: 'prj_1',
      target: 'production',
      name: 'maghz-acme',
      gitSource: { type: 'github', repoId: 42, ref: 'main' },
    });

    expect(await vercel.getDeployment('dpl_1')).toMatchObject({ id: 'dpl_1', readyState: 'READY' });
    await vercel.setAiBudget({ projectId: 'prj_1', limitUsd: 50, refreshPeriod: 'monthly' });
    expect(calls[3]).toMatchObject({
      method: 'PUT',
      path: '/ai-gateway/budgets',
      query: { teamId: 'team_1' },
      body: { scopeType: 'project', projectId: 'prj_1', limitAmount: 50, refreshPeriod: 'monthly' },
    });
  });

  it('maps network errors and provider failures to readable errors', async () => {
    const offline = vi.fn(async () => { throw new TypeError('fetch failed'); });
    await expect(createVercelAdapter({ token: 't', fetchImpl: offline }).findProjectByName('x')).rejects.toThrow(/vercel: network error/);

    const failing = makeRouter([
      { method: 'POST', match: '/v11/projects', reply: { status: 409, body: { error: { message: 'project already exists' } } } },
    ]);
    await expect(createVercelAdapter({ token: 't', fetchImpl: failing.fetchImpl }).createProject({ name: 'x' }))
      .rejects.toThrow(/create project failed \(409\): project already exists/);

    expect(() => createVercelAdapter({})).toThrow(/requires token/);
  });
});

describe('provisioner + real adapters over a fake HTTP transport', () => {
  it('provisions a dedicated tenant end-to-end through the real adapter code', async () => {
    const { fetchImpl, calls } = makeRouter([
      { method: 'GET', match: '/api/v2/projects', reply: { status: 200, body: { projects: [] } } },
      {
        method: 'POST',
        match: '/api/v2/projects',
        reply: {
          status: 201,
          body: {
            project: { id: 'proj_e2e', name: 'maghz-e2e' },
            connection_uris: [{ connection_uri: 'postgres://app:pw@ep-e2e.neon.tech/maghz-e2e' }],
            operations: [],
          },
        },
      },
      { method: 'GET', match: '/v9/projects/maghz-e2e', reply: { status: 404, body: {} } },
      { method: 'POST', match: '/v11/projects', reply: { status: 200, body: { id: 'prj_e2e', name: 'maghz-e2e' } } },
      { method: 'POST', match: '/v10/projects/prj_e2e/env', reply: { status: 201, body: { created: {}, failed: [] } } },
      { method: 'POST', match: '/v10/projects/prj_e2e/domains', reply: { status: 200, body: { name: 'e2e.maghz.app', verified: true } } },
      { method: 'POST', match: '/v13/deployments', reply: { status: 200, body: { id: 'dpl_e2e', readyState: 'READY' } } },
      { method: 'PUT', match: '/ai-gateway/budgets', reply: { status: 200, body: { ok: true } } },
    ]);

    const plane = createControlPlane({
      tenants: [],
      serviceToken: 'svc-token-0123456789abcdef',
      signingSecret: 'signing-secret-0123456789abcdef',
      baseDomain: 'maghz.app',
    });
    const migrate = vi.fn(async () => {});
    const provisioner = createProvisioner({
      plane,
      neon: createNeonAdapter({ apiKey: 'neon_k', fetchImpl }),
      vercel: createVercelAdapter({ token: 'vercel_k', teamId: 'team_1', fetchImpl }),
      migrate,
      baseDomain: 'maghz.app',
      platformUrl: 'https://platform.maghz.app',
      serviceToken: 'svc-token-0123456789abcdef',
      relaySecret: 'relay-secret-0123456789abcdef',
    });

    const result = await provisioner.provisionTenant({
      slug: 'e2e',
      companyName: 'E2E Co',
      adminEmail: 'owner@e2e.test',
      plan: {
        id: 'business', name: 'Business', dedicated: true, aiAllowanceUsd: 50,
        features: { ai: true, jev: true, handoffSso: true, sandboxJobs: true },
        limits: { users: 50, companies: 10, maxTokensPerRequest: 8192, sandboxMinutes: 60 },
        ai: { models: ['openai/gpt-4o-mini'] },
      },
    });

    expect(result.ok).toBe(true);
    expect(result.tenant).toMatchObject({ slug: 'e2e', status: 'active', domains: ['e2e.maghz.app'] });
    expect(migrate).toHaveBeenCalledWith(expect.objectContaining({
      databaseUrl: 'postgres://app:pw@ep-e2e.neon.tech/maghz-e2e',
      slug: 'e2e',
      adminEmail: 'owner@e2e.test',
    }));

    const sequence = calls.map((c) => `${c.method} ${c.path}`);
    expect(sequence).toEqual([
      'GET /api/v2/projects',
      'POST /api/v2/projects',
      'GET /v9/projects/maghz-e2e',
      'POST /v11/projects',
      'POST /v10/projects/prj_e2e/env',
      'POST /v10/projects/prj_e2e/env',
      'POST /v10/projects/prj_e2e/env',
      'POST /v10/projects/prj_e2e/env',
      'POST /v10/projects/prj_e2e/env',
      'POST /v10/projects/prj_e2e/env',
      'POST /v10/projects/prj_e2e/env',
      'POST /v10/projects/prj_e2e/domains',
      'POST /v13/deployments',
      'PUT /ai-gateway/budgets',
    ]);
    const envBodies = calls.filter((c) => c.path === '/v10/projects/prj_e2e/env').map((c) => c.body);
    expect(envBodies.map((b) => b.key)).toEqual([
      'APP_MODE', 'PLATFORM_URL', 'PLATFORM_SERVICE_TOKEN', 'MANAGED_BASE_DOMAIN',
      'MAGHZ_RELAY_SECRET', 'TENANT_ID', 'TENANT_SLUG',
    ]);
    expect(envBodies.some((b) => b.key === 'DATABASE_URL')).toBe(false);
    expect(envBodies.find((b) => b.key === 'PLATFORM_SERVICE_TOKEN').type).toBe('sensitive');
    // Provider tokens are only used in Authorization headers.
    expect(calls.every((c) => c.headers.authorization.startsWith('Bearer '))).toBe(true);
  });
});

/**
 * Real HTTP adapters for the provisioning saga — Neon API + Vercel REST.
 *
 * These implement the adapter interfaces `provisioner.mjs` expects, over
 * plain `fetch` (no SDK dependency, so the reference service stays
 * dependency-free). `fetchImpl` is injectable, so tests pin the exact HTTP
 * calls offline.
 *
 * Endpoints used (documented public APIs):
 *   Neon   POST   {base}/projects            create project (+ connection URI)
 *          GET    {base}/projects?search=    find by name
 *          GET    {base}/operations/{id}     wait for provisioning operations
 *          DELETE {base}/projects/{id}
 *   Vercel GET    {base}/v9/projects/{name}
 *          POST   {base}/v11/projects
 *          POST   {base}/v10/projects/{id}/env?upsert=true
 *          POST   {base}/v10/projects/{id}/domains
 *          POST   {base}/v13/deployments     (body includes optional deploymentSpec)
 *          GET    {base}/v13/deployments/{id}
 *          PUT    {base}/ai-gateway/budgets
 *          DELETE {base}/v9/projects/{id}
 *
 * Tokens are sent as `Authorization: Bearer …` and never logged; errors
 * carry status + provider message only.
 */

function buildUrl(baseUrl, path, query) {
  const url = new URL(`${String(baseUrl || '').replace(/\/+$/, '')}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

function providerMessage(data) {
  if (!data || typeof data !== 'object') return '';
  if (data.error && typeof data.error === 'object' && typeof data.error.message === 'string') return data.error.message;
  if (typeof data.error === 'string') return data.error;
  if (typeof data.message === 'string') return data.message;
  return '';
}

function createHttpClient({ baseUrl, token, fetchImpl = globalThis.fetch, timeoutMs = 15000, label = 'http' }) {
  async function request(method, path, { query, body } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error(`${label}: fetch is unavailable`);
    const url = buildUrl(baseUrl, path, query);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
      throw new Error(`${label}: ${aborted ? 'request timed out' : 'network error'}`);
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text().catch(() => '');
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    return { status: res.status, ok: res.ok, data };
  }
  return { request };
}

function fail(label, action, res) {
  const message = providerMessage(res.data);
  return new Error(`${label}: ${action} failed (${res.status})${message ? `: ${message}` : ''}`);
}

export function createNeonAdapter({
  apiKey,
  fetchImpl = globalThis.fetch,
  baseUrl = 'https://console.neon.tech/api/v2',
  orgId = '',
  pgVersion = 17,
  timeoutMs = 15000,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  operationPollMs = 1000,
  operationTimeoutMs = 120000,
} = {}) {
  if (!apiKey) throw new Error('neon adapter requires apiKey');
  const http = createHttpClient({ baseUrl, token: apiKey, fetchImpl, timeoutMs, label: 'neon' });

  async function waitForOperation(id) {
    const deadline = now() + operationTimeoutMs;
    for (;;) {
      const res = await http.request('GET', `/operations/${encodeURIComponent(id)}`);
      if (!res.ok) throw fail('neon', `operation ${id} lookup`, res);
      const operation = res.data && res.data.operation ? res.data.operation : null;
      const status = String((operation && operation.status) || '').toLowerCase();
      if (status === 'finished') return;
      if (status === 'failed' || status === 'error' || status === 'cancelled') {
        throw new Error(`neon: operation ${id} ${status}`);
      }
      if (now() >= deadline) throw new Error(`neon: operation ${id} timed out`);
      await sleep(operationPollMs);
    }
  }

  return {
    async findProjectByName(name) {
      const res = await http.request('GET', '/projects', {
        query: { search: name, limit: 100, ...(orgId ? { org_id: orgId } : {}) },
      });
      if (!res.ok) throw fail('neon', 'project lookup', res);
      const list = res.data && Array.isArray(res.data.projects) ? res.data.projects : [];
      const match = list.find((p) => p && p.name === name);
      return match ? { id: match.id, name: match.name } : null;
    },

    async createProject({ name, region }) {
      const res = await http.request('POST', '/projects', {
        body: {
          project: {
            name,
            region_id: region || 'aws-eu-central-1',
            pg_version: pgVersion,
            ...(orgId ? { org_id: orgId } : {}),
          },
        },
      });
      if (!res.ok) throw fail('neon', 'create project', res);
      const data = res.data || {};
      const project = data.project || {};
      const firstUri = Array.isArray(data.connection_uris) ? data.connection_uris[0] : null;
      const databaseUrl = firstUri && typeof firstUri.connection_uri === 'string' ? firstUri.connection_uri : '';
      if (!project.id || !databaseUrl) throw new Error('neon: create project returned no project id or connection URI');
      // Neon creates the project asynchronously: wait until every operation finishes
      // so the following migrate step can actually connect.
      const operations = Array.isArray(data.operations) ? data.operations : [];
      for (const operation of operations) {
        if (operation && operation.id) await waitForOperation(operation.id);
      }
      return { id: project.id, name: project.name || name, databaseUrl };
    },

    async deleteProject(id) {
      const res = await http.request('DELETE', `/projects/${encodeURIComponent(id)}`);
      if (!res.ok && res.status !== 404) throw fail('neon', 'delete project', res);
    },
  };
}

export function createVercelAdapter({
  token,
  teamId = '',
  fetchImpl = globalThis.fetch,
  baseUrl = 'https://api.vercel.com',
  deploymentSpec = {},
  timeoutMs = 15000,
} = {}) {
  if (!token) throw new Error('vercel adapter requires token');
  const http = createHttpClient({ baseUrl, token, fetchImpl, timeoutMs, label: 'vercel' });
  const team = () => (teamId ? { teamId } : {});

  return {
    async findProjectByName(name) {
      const res = await http.request('GET', `/v9/projects/${encodeURIComponent(name)}`, { query: team() });
      if (res.status === 404) return null;
      if (!res.ok) throw fail('vercel', 'project lookup', res);
      const project = res.data || {};
      return project.id ? { id: project.id, name: project.name || name } : null;
    },

    async createProject({ name, framework }) {
      const res = await http.request('POST', '/v11/projects', {
        query: team(),
        body: { name, framework: framework || 'vite', ssoProtection: null },
      });
      if (!res.ok) throw fail('vercel', 'create project', res);
      const project = res.data || {};
      if (!project.id) throw new Error('vercel: create project returned no id');
      return { id: project.id, name: project.name || name };
    },

    async setEnv(projectId, { key, value, type, target }) {
      const res = await http.request('POST', `/v10/projects/${encodeURIComponent(projectId)}/env`, {
        query: { ...team(), upsert: 'true' },
        body: { key, value, type: type || 'plain', target: target || ['production'] },
      });
      if (!res.ok) throw fail('vercel', `set env ${key}`, res);
      const failed = res.data && Array.isArray(res.data.failed) ? res.data.failed : [];
      if (failed.length > 0) {
        const first = failed[0] || {};
        const detail = (first.error && first.error.message) || 'rejected';
        throw new Error(`vercel: set env ${key} failed: ${detail}`);
      }
    },

    async addDomain(projectId, domain) {
      const res = await http.request('POST', `/v10/projects/${encodeURIComponent(projectId)}/domains`, {
        query: team(),
        body: { name: domain },
      });
      if (!res.ok) throw fail('vercel', 'add domain', res);
      const data = res.data || {};
      return { name: data.name || domain, verified: data.verified === true };
    },

    async createDeployment({ projectId, target, name }) {
      const body = {
        project: projectId,
        target: target || 'production',
        ...(name ? { name } : {}),
        ...deploymentSpec,
      };
      const res = await http.request('POST', '/v13/deployments', { query: team(), body });
      if (!res.ok) throw fail('vercel', 'create deployment', res);
      const data = res.data || {};
      if (!data.id) throw new Error('vercel: create deployment returned no id');
      return {
        id: data.id,
        readyState: data.readyState || data.status || 'QUEUED',
        url: data.url,
      };
    },

    async getDeployment(id) {
      const res = await http.request('GET', `/v13/deployments/${encodeURIComponent(id)}`, { query: team() });
      if (!res.ok) throw fail('vercel', 'get deployment', res);
      const data = res.data || {};
      return {
        id: data.id || id,
        readyState: data.readyState || data.status || 'UNKNOWN',
        url: data.url,
      };
    },

    async setAiBudget({ projectId, limitUsd, refreshPeriod }) {
      const res = await http.request('PUT', '/ai-gateway/budgets', {
        query: team(),
        body: {
          scopeType: 'project',
          projectId,
          limitAmount: limitUsd,
          refreshPeriod: refreshPeriod || 'monthly',
        },
      });
      if (!res.ok) throw fail('vercel', 'set AI budget', res);
    },

    async deleteProject(id) {
      const res = await http.request('DELETE', `/v9/projects/${encodeURIComponent(id)}`, { query: team() });
      if (!res.ok && res.status !== 404) throw fail('vercel', 'delete project', res);
    },
  };
}

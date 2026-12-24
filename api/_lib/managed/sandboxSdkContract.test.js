import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  createVercelSandboxAdapter,
  createSandboxHandlers,
} from '../../../docs_dev/vercel-platform/control-plane/handlers.mjs';
import { createJobWorker } from '../../../docs_dev/vercel-platform/control-plane/worker.mjs';
import { createComputeMeter } from '../../../docs_dev/vercel-platform/control-plane/computeUsage.mjs';
import { createMemoryStore } from '../../../docs_dev/vercel-platform/control-plane/store.mjs';

/**
 * Contract test against the REAL `@vercel/sandbox` package (no fake `createSandbox`
 * — the actual SDK `Sandbox` class runs and parses Zod-validated API frames over a
 * mocked `fetch` transport).
 *
 * Resolution order:
 *   1. Installed `@vercel/sandbox` package (when control-plane deps are installed).
 *   2. `VERCEL_SANDBOX_SDK_DIR` pointing at an SDK install dir (its `dist/index.js`
 *      or root dir) — used to run against an isolated SDK without adding it to
 *      the desktop app's dependency tree.
 *
 * Skips cleanly when neither is present (the offline adapter tests in
 * `sandboxHandlers.test.js` always run).
 */
function resolveSdkEntry() {
  const req = createRequire(import.meta.url);
  if (process.env.VERCEL_SANDBOX_SDK_DIR) {
    const base = process.env.VERCEL_SANDBOX_SDK_DIR;
    return base.endsWith('.js') ? base : join(base, 'dist', 'index.js');
  }
  try {
    return req.resolve('@vercel/sandbox');
  } catch {
    return null;
  }
}

const sdkEntry = resolveSdkEntry();
const describeSdk = sdkEntry ? describe : describe.skip;

function toFileHref(p) {
  return p.startsWith('file:') ? p : pathToFileURL(p).href;
}

function makeMockTransport(stdoutText, captured) {
  const now = Date.now();
  const session = (extra = {}) => ({
    id: 'sess_1',
    memory: 2048,
    vcpus: 1,
    region: 'iad1',
    timeout: 120_000,
    status: 'running',
    requestedAt: now,
    startedAt: now,
    createdAt: now,
    updatedAt: now,
    cwd: '/workspace',
    ...extra,
  });
  const sandboxObj = {
    name: 'maghz-sdk-test',
    persistent: false,
    region: 'iad1',
    status: 'running',
    createdAt: now,
    updatedAt: now,
    currentSessionId: 'sess_1',
    image: 'vercel/sandbox/universal:latest',
    timeout: 120_000,
    networkPolicy: { mode: 'deny-all' },
  };
  const cmdObj = (exitCode = null) => ({
    id: 'cmd_1',
    name: 'node',
    args: ['/workspace/run.mjs'],
    cwd: '/workspace',
    sessionId: 'sess_1',
    exitCode,
    durationMs: 800,
    startedAt: now,
  });
  const ndjson = [
    JSON.stringify({ command: cmdObj(null) }),
    JSON.stringify({ stream: 'stdout', data: stdoutText }),
    JSON.stringify({ command: cmdObj(0) }),
  ].join('\n') + '\n';

  const mockFetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    const method = opts.method || 'GET';
    if (u.pathname === '/v3/sandboxes' && method === 'POST') {
      captured.createBody = JSON.parse(String(opts.body || '{}'));
      return new Response(JSON.stringify({ sandbox: sandboxObj, session: session(), routes: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.pathname.endsWith('/fs/write')) {
      captured.fsWrites = (captured.fsWrites || 0) + 1;
      // @vercel/sandbox uploads files as a gzipped archive (`application/gzip`).
      const gz = opts.body ? Buffer.from(await new Response(opts.body).arrayBuffer()) : Buffer.alloc(0);
      const raw = gz.length ? gunzipSync(gz).toString('utf8') : '';
      if (raw.includes('run.mjs') && raw.includes('fs.readFileSync')) captured.sawRunnerFile = true;
      if (raw.includes('input.json') && raw.includes('"rows"')) captured.sawInputFile = true;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname.endsWith('/cmd')) {
      captured.cmdBody = JSON.parse(String(opts.body || '{}'));
      return new Response(ndjson, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
    }
    if (u.pathname.endsWith('/stop')) {
      captured.stopped = (captured.stopped || 0) + 1;
      return new Response(JSON.stringify({
        session: session({ status: 'stopped', activeCpuDurationMs: 2_450, networkTransfer: { ingress: 120, egress: 340 } }),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return mockFetch;
}

describeSdk('createVercelSandboxAdapter against the REAL @vercel/sandbox package', () => {
  it('executes report-export through the real SDK create/writeFiles/runCommand/stop cycle and meters real CPU duration', async () => {
    const expectedCsv = 'code,name\nA1,Hello\n';
    const stdoutText = JSON.stringify({
      format: 'csv',
      rows: 1,
      bytes: expectedCsv.length,
      content: Buffer.from(expectedCsv).toString('base64'),
    });
    const captured = {};
    const mockFetch = makeMockTransport(stdoutText, captured);

    const loadSdk = () => import(toFileHref(sdkEntry));
    const adapter = createVercelSandboxAdapter({ loadSdk });
    // Inject the mock transport + explicit credentials into every Sandbox.create call,
    // exactly as handlers.mjs would receive options from Vercel Sandbox.
    const createSandbox = (options) =>
      adapter.createSandbox({
        ...options,
        token: 'test-sdk-token-0123456789',
        teamId: 'team_sdk_test',
        projectId: 'prj_sdk_test',
        fetch: mockFetch,
      });

    const store = createMemoryStore({
      tenants: [{ id: 'ten_sdk', slug: 'sdk', status: 'active', limits: { sandboxMinutes: 30 } }],
    });
    const meter = createComputeMeter({ store });

    // Wire real handlers with meter hook to verify SDK usage → billing end-to-end.
    const handlers = createSandboxHandlers({ createSandbox });
    await store.createJob({
      requestId: 'req-sdk-1',
      job: { id: 'job_sdk_1', tenantId: 'ten_sdk', kind: 'report-export', estMinutes: 2, status: 'queued', createdAt: Date.now(), startedAt: null, finishedAt: null, result: null, error: null },
      payload: { format: 'csv', rows: [{ code: 'A1', name: 'Hello' }] },
    });
    const worker = createJobWorker({ store, handlers, meterJob: meter });
    const ran = await worker.runOnce();

    expect(ran.status).toBe('completed');
    expect(worker.inspect().stats.completed).toBe(1);
    const done = await store.getJob('job_sdk_1', 'ten_sdk');
    expect(done.status).toBe('completed');
    expect(Buffer.from(done.result.content, 'base64').toString('utf8')).toBe(expectedCsv);
    expect(done.result.usage).toMatchObject({
      activeCpuDurationMs: 2_450,
      networkTransfer: { ingress: 120, egress: 340 },
    });

    // Verify the REAL SDK received & sent the expected security constraints.
    expect(captured.createBody).toMatchObject({
      image: 'vercel/sandbox/universal:latest',
      persistent: false,
      resources: { vcpus: 1 },
      networkPolicy: { mode: 'deny-all' },
    });
    expect(captured.createBody.env).toBeUndefined();
    expect(captured.sawRunnerFile).toBe(true);
    expect(captured.sawInputFile).toBe(true);
    expect(captured.cmdBody).toMatchObject({ command: 'node', args: ['/workspace/run.mjs'], wait: true });
    expect(captured.stopped).toBe(1);

    // Metering consumed the real SDK's activeCpuDurationMs (2450ms → 1 billable min).
    expect(await store.getComputeUsage('ten_sdk', new Date().toISOString().slice(0, 7))).toBe(1);
    expect(worker.inspect().stats.metered).toBe(1);
  });

  it('stops the real SDK session even when the command exits non-zero', async () => {
    const captured = {};
    const mockFetch = makeMockTransport('ignored', captured);
    const adapter = createVercelSandboxAdapter({ loadSdk: () => import(toFileHref(sdkEntry)) });
    const createSandbox = (options) =>
      adapter.createSandbox({
        ...options,
        token: 'test-sdk-token-0123456789',
        teamId: 'team_sdk_test',
        projectId: 'prj_sdk_test',
        fetch: mockFetch,
      });

    // Override transport for a failing NDJSON frame with exitCode 2.
    const baseFetch = mockFetch;
    const failFetch = async (url, opts) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/cmd')) {
        const now = Date.now();
        const baseCmd = { id: 'cmd_1', name: 'node', args: ['/workspace/run.mjs'], cwd: '/workspace', sessionId: 'sess_1', startedAt: now };
        const lines = [
          JSON.stringify({ command: { ...baseCmd, exitCode: null } }),
          JSON.stringify({ stream: 'stderr', data: 'boom' }),
          JSON.stringify({ command: { ...baseCmd, exitCode: 2, durationMs: 100 } }),
        ].join('\n') + '\n';
        return new Response(lines, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
      }
      return baseFetch(url, opts);
    };
    const createSandboxFail = (options) =>
      adapter.createSandbox({ ...options, token: 'test-sdk-token-0123456789', teamId: 'team_sdk_test', projectId: 'prj_sdk_test', fetch: failFetch });

    const handlers = createSandboxHandlers({ createSandbox: createSandboxFail });
    await expect(handlers['excel-import']({
      id: 'job_fail_sdk', tenantId: 'ten_sdk', estMinutes: 1,
      payload: { rows: [{ a: 1 }], required: ['a'] },
    })).rejects.toThrow(/excel-import failed \(exit 2\)/);
    expect(captured.stopped).toBe(1); // stop() ran in finally via the REAL SDK
  });
});

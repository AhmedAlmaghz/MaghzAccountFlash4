import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import {
  createVercelSandboxAdapter,
  createSandboxHandlers,
  RUNNERS,
} from '../../../docs_dev/vercel-platform/control-plane/handlers.mjs';
import { createMemoryStore } from '../../../docs_dev/vercel-platform/control-plane/store.mjs';
import { createJobWorker } from '../../../docs_dev/vercel-platform/control-plane/worker.mjs';

/**
 * Offline sandbox that executes the REAL runner scripts with Node inside a
 * temp directory, so the tests validate both the handler lifecycle and the
 * generated JS itself — not just canned stdout from a mock.
 */
function makeLocalSandbox({ extraEnv = {}, stopResult } = {}) {
  const calls = [];
  const dir = mkdtempSync(join(tmpdir(), 'maghz-sbx-'));
  const createSandbox = vi.fn(async (options) => {
    calls.push({ op: 'create', options });
    return {
      async writeFiles(files) {
        calls.push({ op: 'writeFiles', files });
        for (const f of files) writeFileSync(f.path, f.content);
      },
      async runCommand({ cmd, args, timeoutMs }) {
        calls.push({ op: 'runCommand', cmd, args, timeoutMs });
        return new Promise((resolve) => {
          execFile(cmd, args, {
            cwd: dir,
            env: { ...process.env, ...extraEnv },
            encoding: 'utf8',
            timeout: Math.min(timeoutMs, 10_000),
            stdio: ['ignore', 'pipe', 'pipe'],
          }, (err, stdout, stderr) => {
            resolve({
              exitCode: err ? (Number.isInteger(err.code) ? err.code : 1) : 0,
              stdout: async () => String(stdout || ''),
              stderr: async () => String(stderr || (err ? err.message : '')),
            });
          });
        });
      },
      async stop() {
        calls.push({ op: 'stop' });
        return stopResult ?? { activeCpuDurationMs: 1500, networkTransfer: { ingress: 12, egress: 34 } };
      },
    };
  });
  return { createSandbox, calls, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeJob(kind, payload, over = {}) {
  return {
    id: `job_${kind}`,
    tenantId: 'ten_1',
    userId: 'u1',
    companyId: 'c1',
    kind,
    estMinutes: 2,
    status: 'running',
    payload,
    ...over,
  };
}

const temps = [];
function track(sandbox) {
  temps.push(sandbox.cleanup);
  return sandbox;
}

beforeEach(() => {
  temps.length = 0;
});

afterEach(() => {
  for (const fn of temps.splice(0)) {
    try { fn(); } catch { /* ignore */ }
  }
});

describe('Vercel Sandbox adapter', () => {
  it('loads @vercel/sandbox lazily and maps the normalized handler surface', async () => {
    const stop = vi.fn(async () => ({ activeCpuDurationMs: 900 }));
    const writeFiles = vi.fn(async () => {});
    const runCommand = vi.fn(async () => ({ exitCode: 0, stdout: async () => 'ok' }));
    let createOpts = null;
    const loadSdk = vi.fn(async () => ({
      Sandbox: {
        create: vi.fn(async (opts) => {
          createOpts = opts;
          return { writeFiles, runCommand, stop };
        }),
      },
    }));
    const adapter = createVercelSandboxAdapter({ loadSdk });
    expect(loadSdk).not.toHaveBeenCalled();

    const sb = await adapter.createSandbox({ image: 'img', timeout: 5000, resources: { vcpus: 1 } });
    expect(loadSdk).toHaveBeenCalledTimes(1);
    expect(createOpts).toEqual({ image: 'img', timeout: 5000, resources: { vcpus: 1 } });
    await sb.writeFiles([{ path: 'a', content: 'b' }]);
    await sb.runCommand({ cmd: 'node', args: ['run.mjs'], timeoutMs: 4000 });
    await sb.stop();
    expect(writeFiles).toHaveBeenCalledWith([{ path: 'a', content: 'b' }]);
    expect(runCommand).toHaveBeenCalledWith('node', ['run.mjs'], { timeoutMs: 4000 });
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe('createSandboxHandlers — real runner execution', () => {
  it('runs excel-import validation and returns usage from stop()', async () => {
    const sb = track(makeLocalSandbox());
    const handlers = createSandboxHandlers({ createSandbox: sb.createSandbox, workdir: sb.dir });
    const out = await handlers['excel-import'](makeJob('excel-import', {
      rows: [{ sku: 'A', qty: 2 }, { sku: 'B' }],
      required: ['sku', 'qty'],
    }));

    expect(out).toMatchObject({
      simulated: false,
      sandbox: true,
      kind: 'excel-import',
      rows: 2,
      valid: 1,
      invalid: 1,
      errors: [{ row: 2, missing: ['qty'] }],
    });
    expect(out.usage.activeCpuDurationMs).toBe(1500);
    expect(out.usage.networkTransfer).toEqual({ ingress: 12, egress: 34 });

    const created = sb.calls.find((c) => c.op === 'create');
    expect(created.options).toMatchObject({
      networkPolicy: 'deny-all',
      persistent: false,
      timeout: 120_000, // estMinutes 2
      resources: { vcpus: 1 },
      tags: { tenant: 'ten_1', kind: 'excel-import' },
    });
    expect(created.options.env).toBeUndefined();
    expect(sb.calls.some((c) => c.op === 'stop')).toBe(true);
    const files = sb.calls.find((c) => c.op === 'writeFiles').files;
    const posixDir = sb.dir.replace(/\\/g, '/');
    expect(files.map((f) => f.path)).toEqual([`${sb.dir}/run.mjs`, `${sb.dir}/input.json`]);
    expect(readFileSync(join(sb.dir, 'run.mjs'), 'utf8')).toBe(
      RUNNERS['excel-import'].split('__WORKDIR__').join(posixDir)
    );
  });

  it('runs report-export in csv, json and html formats', async () => {
    const sb = track(makeLocalSandbox());
    const handlers = createSandboxHandlers({ createSandbox: sb.createSandbox, workdir: sb.dir });
    const rows = [{ name: 'A,B', total: 10 }, { name: 'C', total: 20 }];
    for (const format of ['csv', 'json', 'html']) {
      const out = await handlers['report-export'](makeJob('report-export', { format, rows }));
      expect(out.format).toBe(format);
      expect(out.rows).toBe(2);
      const text = Buffer.from(out.content, 'base64').toString('utf8');
      if (format === 'csv') expect(text).toContain('"A,B"');
      if (format === 'json') expect(JSON.parse(text)).toEqual(rows);
      if (format === 'html') expect(text).toContain('<th>name</th>');
    }
    expect(sb.calls.filter((c) => c.op === 'stop')).toHaveLength(3);
  });

  it('runs ai-batch against the AI Gateway with restricted egress', async () => {
    const gateway = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: `echo:${JSON.parse(body).messages[0].content}` } }] }));
      });
    });
    await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const { port } = gateway.address();
    const sb = track(makeLocalSandbox({ extraEnv: { AI_GATEWAY_URL: `http://127.0.0.1:${port}/v1/chat/completions` } }));
    try {
      const handlers = createSandboxHandlers({ createSandbox: sb.createSandbox, workdir: sb.dir });
      const out = await handlers['ai-batch'](makeJob('ai-batch', {
        items: [{ id: '1', prompt: 'hello' }, { id: '2', prompt: 'world' }],
      }));
      expect(out).toMatchObject({ items: 2, succeeded: 2, failed: 0 });
      expect(out.results[0].text).toBe('echo:hello');
      expect(sb.calls.find((c) => c.op === 'create').options.networkPolicy).toEqual({ allow: ['ai-gateway.vercel.sh'] });
    } finally {
      await new Promise((resolve) => gateway.close(resolve));
    }
  });

  it('caps session timeout and vCPUs and never passes secrets', async () => {
    const sb = track(makeLocalSandbox());
    const handlers = createSandboxHandlers({
      createSandbox: sb.createSandbox,
      workdir: sb.dir,
      maxSessionMs: 60_000,
      maxVcpus: 2,
    });
    await handlers['report-export'](makeJob('report-export', { format: 'json', rows: [] }, {
      estMinutes: 240,
      vcpus: 99,
      env: { DATABASE_URL: 'postgres://secret' },
    }));
    const created = sb.calls.find((c) => c.op === 'create');
    expect(created.options.timeout).toBe(60_000);
    expect(created.options.resources.vcpus).toBe(2);
    const run = sb.calls.find((c) => c.op === 'runCommand');
    expect(JSON.stringify(run)).not.toContain('postgres://secret');
  });
});

describe('createSandboxHandlers — fail-closed behaviour', () => {
  it('rejects invalid payloads before creating a sandbox', async () => {
    const sb = track(makeLocalSandbox());
    const handlers = createSandboxHandlers({ createSandbox: sb.createSandbox, workdir: sb.dir });
    await expect(handlers['ai-batch'](makeJob('ai-batch', { items: [] }))).rejects.toThrow(/1\.\.200 items/);
    await expect(handlers['excel-import'](makeJob('excel-import', { rows: [] }))).rejects.toThrow(/rows/);
    await expect(handlers['ai-batch'](makeJob('ai-batch', { items: [{ prompt: 'x' }], pad: 'x'.repeat(40_000) })))
      .rejects.toThrow(/payload too large/);
    expect(sb.createSandbox).not.toHaveBeenCalled();
  });

  it('requires a createSandbox factory', () => {
    expect(() => createSandboxHandlers({})).toThrow(/createSandbox factory is required/);
  });

  it('surfaces non-zero exit codes with stderr (truncated) and still stops the sandbox', async () => {
    const sb = track(makeLocalSandbox());
    // Overwrite the runner with a failing script after creation to exercise exitCode != 0.
    const base = sb.createSandbox;
    sb.createSandbox = async (opts) => {
      const instance = await base(opts);
      const original = instance.writeFiles;
      instance.writeFiles = async (files) => {
        await original(files.map((f) => f.path.endsWith('run.mjs')
          ? { ...f, content: Buffer.from('console.error("boom: " + "x".repeat(500)); process.exit(2);') }
          : f));
      };
      return instance;
    };
    const handlers = createSandboxHandlers({ createSandbox: sb.createSandbox, workdir: sb.dir });
    await expect(handlers['excel-import'](makeJob('excel-import', { rows: [{ a: 1 }] })))
      .rejects.toThrow(/excel-import failed \(exit 2\): boom:/);
    expect(sb.calls.some((c) => c.op === 'stop')).toBe(true);
  });

  it('rejects invalid runner output and swallows stop() errors', async () => {
    const sb = track(makeLocalSandbox({ stopResult: null }));
    const base = sb.createSandbox;
    sb.createSandbox = async (opts) => {
      const instance = await base(opts);
      const original = instance.writeFiles;
      instance.writeFiles = async (files) => {
        await original(files.map((f) => f.path.endsWith('run.mjs')
          ? { ...f, content: Buffer.from('process.stdout.write("not json");') }
          : f));
      };
      instance.stop = async () => {
        sb.calls.push({ op: 'stop' });
        throw new Error('stop failed');
      };
      return instance;
    };
    const handlers = createSandboxHandlers({ createSandbox: sb.createSandbox, workdir: sb.dir });
    await expect(handlers['report-export'](makeJob('report-export', { rows: [] })))
      .rejects.toThrow(/produced invalid output/);
    expect(sb.calls.some((c) => c.op === 'stop')).toBe(true);
  });
});

describe('createSandboxHandlers — worker integration', () => {
  it('executes a queued job through createJobWorker and persists the result', async () => {
    const sb = track(makeLocalSandbox());
    const store = createMemoryStore({ tenants: [] });
    const job = {
      id: 'job_worker_1',
      tenantId: 'ten_1',
      userId: 'u1',
      companyId: 'c1',
      kind: 'excel-import',
      estMinutes: 1,
      status: 'queued',
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
    };
    store.createJob({ requestId: 'req-1', job, payload: { rows: [{ sku: 'X' }], required: ['sku'] } });
    const worker = createJobWorker({
      store,
      handlers: createSandboxHandlers({ createSandbox: sb.createSandbox, workdir: sb.dir }),
    });
    await worker.drain({ max: 5 });

    const done = store.getJob(job.id, 'ten_1');
    expect(done.status).toBe('completed');
    expect(done.result).toMatchObject({ simulated: false, sandbox: true, valid: 1, invalid: 0 });
    expect(done.result.usage.activeCpuDurationMs).toBe(1500);
    expect(worker.inspect().stats).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
  });
});

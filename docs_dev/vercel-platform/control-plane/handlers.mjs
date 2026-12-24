/**
 * Real execution handlers for managed background jobs — Vercel Sandbox.
 *
 * `worker.mjs` calls `handlers[kind](job)` after atomically claiming a queued
 * job. `createDemoHandlers()` completes instantly with `{ simulated: true }`
 * for the local runner; this module provides production handlers that run
 * each job kind inside an isolated Firecracker microVM via `@vercel/sandbox`.
 *
 * Security / cost posture (STUDY §3.5 + §10.2):
 *   - No tenant DB URL, relay secret or API key is ever passed into the
 *     sandbox. `networkPolicy` is restricted per kind (`deny-all` except
 *     `ai-batch`, which may reach `ai-gateway.vercel.sh` using Vercel-managed
 *     credentials). Secrets never appear in command arguments or env.
 *   - `persistent: false` — no snapshot storage billed after the run.
 *   - Session timeout is derived from the job's `estMinutes` and capped by
 *     `maxSessionMs`; vCPUs are capped by `maxVcpus`. Both bound spend.
 *   - `sandbox.stop()` is always called in `finally` (to end compute charges)
 *     and its `activeCpuDurationMs` / `networkTransfer` are returned as
 *     `usage` so the control plane can bill the tenant's sandbox minutes.
 *
 * `@vercel/sandbox` is loaded lazily through `createVercelSandboxAdapter()`,
 * so the reference service stays dependency-free and all handlers can be
 * tested offline with an injectable `createSandbox` factory.
 */

import { normalizeImportRows, IMPORT_ENTITIES, EXPORT_DATASETS } from './tenantDataBridge.mjs';

const MAX_PAYLOAD_BYTES = 32 * 1024;
const MAX_SESSION_MS = 24 * 60 * 60 * 1000;
const MAX_VCPUS = 4;
const MAX_AI_BATCH_ITEMS = 200;
const MAX_IMPORT_ROWS = 20_000;
const MAX_EXPORT_BYTES = 2 * 1024 * 1024;
const WORKDIR = '/workspace';

/** Load `@vercel/sandbox` lazily and normalise its surface for the handlers. */
export function createVercelSandboxAdapter({ loadSdk } = {}) {
  // Dynamic specifier keeps `@vercel/sandbox` an optional runtime dependency:
  // bundlers must not try to resolve it at build time when it is not installed.
  const loader = loadSdk || (() => {
    const name = ['@vercel', 'sandbox'].join('/');
    return import(/* @vite-ignore */ name);
  });
  let sdkPromise = null;
  const sdk = () => {
    if (!sdkPromise) sdkPromise = Promise.resolve(loader()).then((m) => m.Sandbox || m.default?.Sandbox || m);
    return sdkPromise;
  };
  return {
    async createSandbox(options) {
      const Sandbox = await sdk();
      const sandbox = await Sandbox.create(options);
      return {
        async writeFiles(files) {
          return sandbox.writeFiles(files);
        },
        async runCommand({ cmd, args, timeoutMs }) {
          return sandbox.runCommand(cmd, args, { timeoutMs });
        },
        async stop() {
          return sandbox.stop();
        },
      };
    },
  };
}

function fail(message) {
  throw new Error(message);
}

function byteLength(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value ?? null), 'utf8');
  } catch {
    return MAX_PAYLOAD_BYTES + 1;
  }
}

function validatePayload(job, maxBytes) {
  const payload = job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload)
    ? job.payload
    : {};
  if (byteLength(payload) > maxBytes) fail('job payload too large');
  return payload;
}

function sessionTimeoutMs(job, maxSessionMs) {
  const minutes = Math.max(1, Math.ceil(Number(job.estMinutes) || 1));
  return Math.min(maxSessionMs, minutes * 60_000);
}

function vcpusFor(job, maxVcpus) {
  const requested = Number(job && job.vcpus) || 1;
  return Math.max(1, Math.min(maxVcpus, Math.floor(requested)));
}

/**
 * Runner scripts are static, trusted code shipped by the platform — never
 * derived from tenant input. Tenant data is written to `/workspace/input.json`
 * and parsed at runtime, so it cannot alter the control flow of the script.
 */
export const RUNNERS = {
  'ai-batch': [
    'import fs from "node:fs";',
    'const input = JSON.parse(fs.readFileSync("__WORKDIR__/input.json", "utf8"));',
    'const items = Array.isArray(input.items) ? input.items : [];',
    'const model = input.model || "openai/gpt-4o-mini";',
    'const endpoint = process.env.AI_GATEWAY_URL || "https://ai-gateway.vercel.sh/v1/chat/completions";',
    'const token = process.env.AI_GATEWAY_TOKEN || "";',
    'const results = [];',
    'for (const item of items) {',
    '  try {',
    '    const res = await fetch(endpoint, {',
    '      method: "POST",',
    '      headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },',
    '      body: JSON.stringify({ model, messages: [{ role: "user", content: String(item.prompt || "") }] }),',
    '    });',
    '    if (!res.ok) throw new Error("AI Gateway " + res.status);',
    '    const data = await res.json();',
    '    results.push({ id: item.id ?? null, ok: true, text: data?.choices?.[0]?.message?.content ?? "" });',
    '  } catch (err) {',
    '    results.push({ id: item.id ?? null, ok: false, error: String(err?.message || err) });',
    '  }',
    '}',
    'process.stdout.write(JSON.stringify({ items: results.length, succeeded: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, results }));',
  ].join('\n'),

  'excel-import': [
    'import fs from "node:fs";',
    'const input = JSON.parse(fs.readFileSync("__WORKDIR__/input.json", "utf8"));',
    'const rows = Array.isArray(input.rows) ? input.rows : [];',
    'const required = Array.isArray(input.required) ? input.required : [];',
    'const valid = [];',
    'const errors = [];',
    'for (let i = 0; i < rows.length; i++) {',
    '  const row = rows[i] && typeof rows[i] === "object" ? rows[i] : {};',
    '  const missing = required.filter(k => row[k] === undefined || row[k] === null || row[k] === "");',
    '  if (missing.length) { errors.push({ row: i + 1, missing }); continue; }',
    '  valid.push(row);',
    '}',
    'process.stdout.write(JSON.stringify({ rows: rows.length, valid: valid.length, invalid: errors.length, errors: errors.slice(0, 50), validRows: valid }));',
  ].join('\n'),

  'report-export': [
    'import fs from "node:fs";',
    'const input = JSON.parse(fs.readFileSync("__WORKDIR__/input.json", "utf8"));',
    'const format = ["csv", "json", "html"].includes(input.format) ? input.format : "csv";',
    'const rows = Array.isArray(input.rows) ? input.rows : [];',
    'let content;',
    'if (format === "json") content = JSON.stringify(rows);',
    'else if (format === "html") {',
    '  const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\\"": "&quot;" }[c]));',
    '  const cols = rows.length ? Object.keys(rows[0]) : [];',
    '  content = "<table><thead><tr>" + cols.map(c => "<th>" + esc(c) + "</th>").join("") + "</tr></thead><tbody>" + rows.map(r => "<tr>" + cols.map(c => "<td>" + esc(r[c]) + "</td>").join("") + "</tr>").join("") + "</tbody></table>";',
    '} else {',
    '  const esc = s => { const v = String(s ?? ""); return /[",\\n]/.test(v) ? "\\"" + v.replace(/"/g, "\\"\\"") + "\\"" : v; };',
    '  const cols = rows.length ? Object.keys(rows[0]) : [];',
    '  content = [cols.join(","), ...rows.map(r => cols.map(c => esc(r[c])).join(","))].join("\\n");',
    '}',
    'const buf = Buffer.from(content, "utf8");',
    'if (buf.length > 2 * 1024 * 1024) throw new Error("report exceeds export size limit");',
    'process.stdout.write(JSON.stringify({ format, rows: rows.length, bytes: buf.length, content: buf.toString("base64") }));',
  ].join('\n'),
};

/** Restricted egress per kind — never allow arbitrary outbound network. */
function networkPolicyFor(kind) {
  return kind === 'ai-batch' ? { allow: ['ai-gateway.vercel.sh'] } : 'deny-all';
}

/**
 * Build the three `createJobWorker` handlers backed by an injected sandbox
 * factory. `createSandbox` is called once per job and receives the exact
 * `Sandbox.create` options; it must return `{ writeFiles, runCommand, stop }`.
 */
export function createSandboxHandlers({
  createSandbox,
  dataBridge = null,
  maxSessionMs = MAX_SESSION_MS,
  maxVcpus = MAX_VCPUS,
  maxPayloadBytes = MAX_PAYLOAD_BYTES,
  image = 'vercel/sandbox/universal:latest',
  region = '',
  workdir = WORKDIR,
  now = () => Date.now(),
} = {}) {
  if (typeof createSandbox !== 'function') {
    throw new Error('createSandbox factory is required');
  }
  const capSessionMs = Math.max(1000, Math.min(MAX_SESSION_MS, Number(maxSessionMs) || MAX_SESSION_MS));
  const capVcpus = Math.max(1, Math.min(MAX_VCPUS, Math.floor(Number(maxVcpus) || MAX_VCPUS)));
  const capPayload = Math.max(256, Math.min(MAX_PAYLOAD_BYTES, Math.floor(Number(maxPayloadBytes) || MAX_PAYLOAD_BYTES)));

  async function execute(kind, job) {
    const payload = validatePayload(job, capPayload);
    const runner = RUNNERS[kind];
    if (!runner) fail(`unsupported job kind: ${kind}`);

    // Kind-specific input validation — fail fast before paying for a microVM.
    let input = payload;
    let exportMeta = null;
    let importMeta = null;
    if (kind === 'ai-batch') {
      const items = Array.isArray(payload.items) ? payload.items : [];
      if (!items.length || items.length > MAX_AI_BATCH_ITEMS) fail(`ai-batch requires 1..${MAX_AI_BATCH_ITEMS} items`);
      input = { items, ...(typeof payload.model === 'string' ? { model: payload.model.slice(0, 120) } : {}) };
    } else if (kind === 'excel-import') {
      const rows = Array.isArray(payload.rows) ? payload.rows : [];
      if (!rows.length || rows.length > MAX_IMPORT_ROWS) fail(`excel-import requires 1..${MAX_IMPORT_ROWS} rows`);
      const entity = typeof payload.entity === 'string' && payload.entity.trim() ? payload.entity.trim() : null;
      if (entity && !IMPORT_ENTITIES[entity]) fail(`unsupported import entity: ${entity}`);
      const applyImport = Boolean(entity) && (payload.dryRun === false || payload.apply === true);
      if ((payload.dryRun === false || payload.apply === true) && !entity) {
        fail('excel-import with dryRun=false requires an entity (products or customers)');
      }
      if (applyImport && (!dataBridge || typeof dataBridge.commitImport !== 'function')) {
        fail('tenant data bridge is not configured on this worker');
      }
      const required = entity
        ? [...new Set([...IMPORT_ENTITIES[entity].required, ...(Array.isArray(payload.required) ? payload.required.filter((k) => typeof k === 'string').slice(0, 50) : [])])]
        : (Array.isArray(payload.required) ? payload.required.filter((k) => typeof k === 'string').slice(0, 50) : []);
      input = {
        rows: entity ? normalizeImportRows(entity, rows) : rows,
        required,
      };
      importMeta = {
        entity,
        dryRun: entity ? !applyImport : false,
        applyImport,
        onDuplicate: payload.onDuplicate === 'skip' ? 'skip' : 'error',
      };
    } else if (kind === 'report-export') {
      const dataset = typeof payload.dataset === 'string' && payload.dataset.trim() ? payload.dataset.trim() : null;
      if (dataset) {
        if (!Object.prototype.hasOwnProperty.call(EXPORT_DATASETS, dataset)) {
          fail(`unknown dataset: ${dataset} (allowed: ${Object.keys(EXPORT_DATASETS).join(', ')})`);
        }
        if (!dataBridge || typeof dataBridge.exportDataset !== 'function') {
          fail('tenant data bridge is not configured on this worker');
        }
        const fetched = await dataBridge.exportDataset({
          tenantId: job.tenantId,
          companyId: job.companyId,
          dataset,
          limit: payload.limit,
          filters: payload.filters && typeof payload.filters === 'object' ? payload.filters : {},
        });
        const rows = Array.isArray(fetched) ? fetched : (Array.isArray(fetched?.rows) ? fetched.rows : []);
        if (byteLength(rows) > 16 * 1024 * 1024) fail('fetched dataset exceeds 16MB sandbox input limit — narrow with limit/filters');
        exportMeta = { dataset, source: 'tenant-db', truncated: Boolean(fetched && !Array.isArray(fetched) && fetched.truncated) };
        input = {
          format: typeof payload.format === 'string' ? payload.format : 'csv',
          rows,
        };
      } else {
        if (byteLength(payload.rows || []) > MAX_EXPORT_BYTES) fail('report-export input too large');
        input = {
          format: typeof payload.format === 'string' ? payload.format : 'csv',
          rows: Array.isArray(payload.rows) ? payload.rows : [],
        };
      }
    }

    const timeoutMs = sessionTimeoutMs(job, capSessionMs);
    let sandbox;
    let stopped = null;
    let parsed = null;
    try {
      sandbox = await createSandbox({
        name: `maghz-${String(job.id || 'job').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60)}`,
        image,
        ...(region ? { region } : {}),
        resources: { vcpus: vcpusFor(job, capVcpus) },
        networkPolicy: networkPolicyFor(kind),
        persistent: false,
        timeout: timeoutMs,
        tags: { tenant: String(job.tenantId || 'unknown').slice(0, 60), kind },
      });
      const dir = String(workdir || WORKDIR).replace(/\/+$/, '');
      const source = runner.split('__WORKDIR__').join(dir.replace(/\\/g, '/'));
      const files = [
        { path: `${dir}/run.mjs`, content: Buffer.from(source, 'utf8'), mode: 0o644 },
        { path: `${dir}/input.json`, content: Buffer.from(JSON.stringify(input), 'utf8'), mode: 0o600 },
      ];
      if (typeof sandbox.writeFiles === 'function') await sandbox.writeFiles(files);
      else if (sandbox.fs && typeof sandbox.fs.writeFile === 'function') {
        for (const f of files) await sandbox.fs.writeFile(f.path, f.content);
      } else fail('sandbox cannot write files');

      const result = await sandbox.runCommand({
        cmd: 'node',
        args: [`${dir}/run.mjs`],
        timeoutMs,
      });
      const stdout = typeof result.stdout === 'function' ? await result.stdout() : String(result.stdout || '');
      if (result.exitCode !== 0) {
        const stderr = typeof result.stderr === 'function' ? await result.stderr() : String(result.stderr || '');
        fail(`${kind} failed (exit ${result.exitCode})${stderr ? `: ${stderr.slice(0, 300)}` : ''}`);
      }
      try {
        parsed = JSON.parse(stdout);
      } catch {
        fail(`${kind} produced invalid output`);
      }
    } finally {
      if (sandbox && typeof sandbox.stop === 'function') {
        try {
          const value = await sandbox.stop();
          if (value && typeof value === 'object') stopped = value;
        } catch {
          /* stopping must never mask the primary result/error */
        }
      }
    }
    const usage = stopped && typeof stopped === 'object'
      ? {
          activeCpuDurationMs: Number(stopped.activeCpuDurationMs) || 0,
          networkTransfer: stopped.networkTransfer || {},
          at: now(),
        }
      : { at: now() };

    // Commit validated rows OUTSIDE the sandbox inside a single transaction
    // on the trusted control-plane worker (DB credentials never enter microVM).
    if (importMeta && importMeta.applyImport) {
      const validRows = Array.isArray(parsed && parsed.validRows) ? parsed.validRows : [];
      const commit = await dataBridge.commitImport({
        tenantId: job.tenantId,
        companyId: job.companyId,
        userId: job.userId || null,
        entity: importMeta.entity,
        rows: validRows,
        onDuplicate: importMeta.onDuplicate,
      });
      return {
        ...parsed,
        simulated: false,
        kind,
        sandbox: true,
        usage,
        entity: importMeta.entity,
        dryRun: false,
        applied: true,
        inserted: commit.inserted,
        skipped: commit.skipped || 0,
        skippedRows: commit.skippedRows || [],
      };
    }

    return {
      ...parsed,
      ...(exportMeta || {}),
      ...(importMeta && importMeta.entity ? { entity: importMeta.entity, dryRun: importMeta.dryRun } : {}),
      simulated: false,
      kind,
      sandbox: true,
      usage,
    };
  }

  return {
    'ai-batch': (job) => execute('ai-batch', job),
    'excel-import': (job) => execute('excel-import', job),
    'report-export': (job) => execute('report-export', job),
  };
}

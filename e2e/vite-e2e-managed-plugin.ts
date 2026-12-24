import type { Plugin, ViteDevServer } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import http from 'node:http';
import { Pool } from 'pg';
import path from 'path';
import { fileURLToPath } from 'url';
import { config as loadEnv } from 'dotenv';
import { createControlPlane } from '../docs_dev/vercel-platform/control-plane/controlPlane.mjs';
import { createMemoryStore } from '../docs_dev/vercel-platform/control-plane/store.mjs';
import { createJobWorker, createDemoHandlers } from '../docs_dev/vercel-platform/control-plane/worker.mjs';
import { createPlatformClient } from '../api/_lib/managed/platformClient.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Managed-hosting E2E stub.
 *
 * The real managed runtime asks the control plane (over HMAC-signed
 * internal calls) which tenant owns the Host header. Tests cannot reach a
 * real control plane, so this dev-only plugin plays that role — but it
 * reuses the REAL server handlers (`api/_lib/relayHandler.js`,
 * `api/_lib/managed/handoff.js`) with a fake platform resolver that points
 * at the same local Postgres the rest of the E2E suite uses.
 *
 * Activation is per-request via the `x-e2e-managed` header (Playwright
 * `extraHTTPHeaders`), so every other spec keeps the self-hosted path:
 *
 *   x-e2e-managed: active | trialing | past_due | suspended |
 *                  provisioning | archived | unavailable
 *
 * Endpoints served when the header is present:
 *   GET  /api/runtime-config        → managed context for the scenario
 *   GET/POST /api/db                → real relay handler (managed mode)
 *   POST /api/auth/handoff          → real handoff handler (token "e2e:<email>")
 *   GET  /api/ai/models             → plan model list
 *   POST /api/ai/chat/completions   → canned OpenAI-compatible completion
 *   POST /api/jev-systemone         → canned System One answer
 *   GET/POST /api/jobs              → real jobs handler backed by an in-memory
 *                                     control-plane store + demo worker
 *   GET  /api/health                → { ok, mode: 'managed' }
 */

const E2E_HEADER = 'x-e2e-managed';
const RELAY_SECRET = 'e2e-managed-relay-secret-0123456789abcdef';
const MANAGED_MODELS = ['openai/gpt-4o-mini', 'anthropic/claude-3-5-haiku'];
const KNOWN_STATUSES = ['active', 'trialing', 'past_due', 'suspended', 'provisioning', 'archived'];
/** Base URL used to verify relay tokens minted by the managed plugin DB stub. */
const E2E_TENANT_DB_URL = 'postgres://maghz:e2e@127.0.0.1:5432/MaghzAccountFlash35';

interface E2EPluginOptions {
  envPath?: string;
}

function scenarioOf(req: IncomingMessage): string | null {
  const raw = req.headers[E2E_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return null;
  const normalized = String(value).trim().toLowerCase();
  return normalized || 'active';
}

function buildDbUrl(env: NodeJS.ProcessEnv): string {
  const host = env.DB_HOST ?? 'localhost';
  const port = env.DB_PORT ?? '5432';
  const database = env.DB_NAME ?? 'MaghzAccountFlash35';
  const user = env.DB_USER ?? 'maghz';
  const password = env.DB_PASSWORD ?? '';
  const auth = password
    ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}`
    : encodeURIComponent(user);
  return `postgres://${auth}@${host}:${port}/${database}`;
}

function buildContext(scenario: string) {
  const status = KNOWN_STATUSES.includes(scenario) ? scenario : 'active';
  const readOnly = status === 'suspended';
  return {
    mode: 'managed' as const,
    tenant: {
      id: 'ten_e2e',
      slug: 'e2e',
      name: 'E2E Tenant',
      status,
      readOnly,
      plan: {
        id: 'pro',
        name: 'Pro',
        trialEndsAt: status === 'trialing' ? '2030-01-01T00:00:00.000Z' : null,
        renewsAt: '2030-02-01T00:00:00.000Z',
      },
    },
    features: { ai: true, jev: true, handoffSso: true, resetData: false, sandboxJobs: true },
    limits: { users: 10, companies: 2, maxTokensPerRequest: 4096, sandboxMinutes: 30 },
    ai: { models: MANAGED_MODELS, defaultModel: MANAGED_MODELS[0] },
    usage: { aiUsedUsd: 1.25, aiAllowanceUsd: 10, periodEnd: '2030-02-01T00:00:00.000Z' },
    // Mirrors a real tenant mid-provisioning: database step finished, migrations running.
    provisioning: status === 'provisioning' ? {
      state: 'running',
      currentStep: 'migrate',
      completedSteps: ['neon-database'],
      failedStep: null,
      plannedSteps: ['neon-database', 'migrate', 'activate'],
      startedAt: Date.now() - 5000,
      finishedAt: null,
    } : null,
    branding: { appName: 'Maghz' },
    platform: { consoleUrl: 'https://console.e2e.test' },
  };
}

function buildTenantRuntime(scenario: string, dbUrl: string) {
  const pub = buildContext(scenario);
  const ctx = {
    ok: true,
    host: '127.0.0.1',
    dbUrl,
    tenant: pub.tenant,
    readOnly: pub.tenant.readOnly,
    features: pub.features,
    limits: pub.limits,
    ai: pub.ai,
    usage: pub.usage,
    branding: pub.branding,
    platform: pub.platform,
  };
  return {
    enabled: true,
    misconfigured: false,
    config: {},
    resolveHost: async () => (scenario === 'unavailable'
      ? { ok: false, status: 503, code: 'platform-unavailable', error: 'platform unavailable' }
      : ctx),
    resetCache: () => {},
    platform: null as null | {
      verifyHandoff: (token: string) => Promise<{ ok: boolean; status: number; data: unknown }>;
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function e2eManagedStub(options: E2EPluginOptions = {}): Plugin {
  let dbUrl = 'postgres://maghz@localhost:5432/MaghzAccountFlash35';

  return {
    name: 'maghz-e2e-managed-stub',
    apply: 'serve',

    // The DB bridge shim injects `window.electronAuth` (desktop-style login
    // against the shimmed database). In managed mode that would bypass the
    // managed relay login entirely — no relay JWT, no tenant scoping. When
    // the page carries the `e2e_managed` cookie (set by the managed spec),
    // trap `window.electronAuth` so `authApi.login` takes the web relay path
    // exactly like a real managed browser.
    transformIndexHtml() {
      const code = `(function(){try{var managed=document.cookie.split(/;\\s*/).some(function(c){return c.indexOf('e2e_managed=')===0;});if(!managed)return;Object.defineProperty(window,'electronAuth',{configurable:true,get:function(){return undefined;},set:function(){}});}catch(e){}})();`;
      return [{ tag: 'script', children: code, injectTo: 'head-prepend' }];
    },

    async configureServer(server: ViteDevServer) {
      loadEnv({ path: options.envPath ?? path.resolve(__dirname, '../.env.local') });
      dbUrl = buildDbUrl(process.env);

      const relayEnv = {
        ...process.env,
        ALLOW_PRIVATE_DB: '1',
        MAGHZ_RELAY_SECRET: process.env.MAGHZ_RELAY_SECRET || RELAY_SECRET,
      };

      // ── Managed jobs (E2E) ────────────────────────────────────────────
      // The real `/api/jobs` handler is used end-to-end: an in-memory
      // control-plane store holds the queued jobs, a demo worker drains
      // them, and a local HTTP control plane signs/verifies the same HMAC
      // contract a deployed platform would.
      const JOBS_SERVICE_TOKEN = 'e2e-jobs-service-token-0123456789';
      const JOBS_SIGNING_SECRET = 'e2e-jobs-signing-secret-0123456789';
      const jobsStore = createMemoryStore({
        tenants: [{
          id: 'ten_e2e',
          slug: 'e2e',
          name: 'E2E Tenant',
          status: 'active',
          dbUrl: E2E_TENANT_DB_URL,
          domains: [],
          plan: { id: 'pro', name: 'Pro' },
          features: { ai: true, jev: true, handoffSso: true, sandboxJobs: true },
          limits: { users: 10, companies: 2, sandboxMinutes: 30 },
          ai: { models: MANAGED_MODELS },
          wallet: { allowanceUsd: 10, usedUsd: 0 },
        }],
      });
      const jobsPlane = createControlPlane({
        store: jobsStore,
        serviceToken: JOBS_SERVICE_TOKEN,
        signingSecret: JOBS_SIGNING_SECRET,
        baseDomain: 'e2e.test',
      });
      const jobsServer = http.createServer((req, res) => {
        void jobsPlane.handle(req, res);
      });
      await new Promise<void>((resolve) => jobsServer.listen(0, '127.0.0.1', () => resolve()));
      const jobsPort = (jobsServer.address() as { port: number }).port;
      const jobsEnv = {
        ...relayEnv,
        APP_MODE: 'managed',
        PLATFORM_URL: `http://127.0.0.1:${jobsPort}`,
        PLATFORM_SERVICE_TOKEN: JOBS_SERVICE_TOKEN,
        MANAGED_BASE_DOMAIN: 'e2e.test',
      };
      const jobsWorker = createJobWorker({
        store: jobsStore,
        handlers: createDemoHandlers(),
        pollMs: 30,
      });
      jobsWorker.start();
      server.httpServer?.once('close', () => {
        jobsWorker.stop();
        jobsServer.close();
      });

      const sharedPools = new Map<string, Pool>();
      const pgPool = (config: Record<string, unknown>) => {
        const key = JSON.stringify(config);
        let pool = sharedPools.get(key);
        if (!pool) {
          pool = new Pool(config as never);
          sharedPools.set(key, pool);
        }
        return pool;
      };

      server.middlewares.use((req, res, next) => {
        const scenario = scenarioOf(req);
        if (!scenario) {
          next();
          return;
        }
        const pathname = new URL(req.url || '/', 'http://localhost').pathname;
        if (!pathname.startsWith('/api/')) {
          next();
          return;
        }
        void (async () => {
          try {
            if (pathname === '/api/runtime-config') {
              if (scenario === 'unavailable') {
                sendJson(res, 503, { mode: 'managed', error: 'platform_unavailable' });
                return;
              }
              const { mode: _mode, ...pub } = buildContext(scenario);
              void _mode;
              sendJson(res, 200, { mode: 'managed', ...pub });
              return;
            }

            if (pathname === '/api/health') {
              sendJson(res, 200, { ok: true, mode: 'managed' });
              return;
            }

            if (pathname === '/api/db') {
              const { createRelayHandler } = await import('../api/_lib/relayHandler.js');
              const relay = createRelayHandler({
                env: relayEnv,
                pgPool,
                managed: buildTenantRuntime(scenario, dbUrl),
              });
              const body = req.method === 'POST' ? await readJsonBody(req) : {};
              const out = await relay.handle({
                method: req.method,
                body,
                headers: req.headers as Record<string, string | string[] | undefined>,
                clientIp: '127.0.0.1',
              });
              sendJson(res, out.status, out.body);
              return;
            }

            if (pathname === '/api/auth/handoff') {
              const { createHandoffHandler } = await import('../api/_lib/managed/handoff.js');
              const runtime = buildTenantRuntime(scenario, dbUrl);
              runtime.platform = {
                verifyHandoff: async (token: string) => {
                  // E2E token format: "e2e:<email>" — anything else is invalid.
                  if (typeof token === 'string' && token.startsWith('e2e:')) {
                    const email = token.slice(4).trim();
                    if (email) return { ok: true, status: 200, data: { valid: true, email, tenantId: 'ten_e2e' } };
                  }
                  return { ok: false, status: 401, data: { valid: false } };
                },
              };
              const handoff = createHandoffHandler({
                env: relayEnv,
                runtime,
                poolFactory: (config: Record<string, unknown>) => new Pool(config as never),
              });
              const body = req.method === 'POST' ? await readJsonBody(req) : {};
              let status = 200;
              let outBody: unknown = {};
              const adapter = {
                status(code: number) {
                  status = code;
                  return { json(b: unknown) { outBody = b; } };
                },
                setHeader(k: string, v: string) { res.setHeader(k, v); },
              };
              await handoff.handle({ method: req.method, body, headers: req.headers as Record<string, string | string[] | undefined> }, adapter);
              sendJson(res, status, outBody);
              return;
            }

            if (pathname === '/api/ai/models') {
              const auth = req.headers.authorization || '';
              if (!String(auth).startsWith('Bearer ')) {
                sendJson(res, 401, { error: { message: 'session expired' } });
                return;
              }
              if (scenario === 'provisioning') { sendJson(res, 423, { error: { message: 'tenant provisioning' } }); return; }
              if (scenario === 'archived') { sendJson(res, 410, { error: { message: 'tenant archived' } }); return; }
              if (scenario === 'suspended') { sendJson(res, 403, { error: { message: 'tenant suspended' } }); return; }
              sendJson(res, 200, {
                object: 'list',
                data: MANAGED_MODELS.map((id) => ({ id, object: 'model' })),
              });
              return;
            }

            if (pathname === '/api/ai/chat/completions') {
              const body = req.method === 'POST' ? await readJsonBody(req) : {};
              res.setHeader('X-Maghz-Ai-Remaining-Usd', '8.75');
              sendJson(res, 200, {
                id: 'chatcmpl-e2e',
                object: 'chat.completion',
                model: typeof body.model === 'string' ? body.model : MANAGED_MODELS[0],
                choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
              });
              return;
            }

            if (pathname === '/api/jobs') {
              const { createJobsHandler } = await import('../api/_lib/managed/jobs.js');
              const runtime = buildTenantRuntime(scenario, dbUrl);
              runtime.platform = createPlatformClient({ env: jobsEnv }) as never;
              const jobs = createJobsHandler({ runtime, env: jobsEnv });
              const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
              let status = 200;
              let outBody: unknown = {};
              const adapter = {
                status(code: number) {
                  status = code;
                  return { json(b: unknown) { outBody = b; } };
                },
                setHeader(k: string, v: string) { res.setHeader(k, v); },
              };
              await jobs.handle(
                { method: req.method, url: req.url, body, headers: req.headers as Record<string, string | string[] | undefined> },
                adapter,
              );
              sendJson(res, status, outBody);
              return;
            }

            if (pathname === '/api/jev-systemone') {
              sendJson(res, 200, {
                model: 'jev-e2e',
                answers: { ping: { type: 'noul', noul: 1 } },
                usage: { input_tokens: 2, output_tokens: 0 },
              });
              return;
            }

            next();
          } catch (err) {
            sendJson(res, 500, { success: false, error: (err as Error).message });
          }
        })();
      });
    },
  };
}

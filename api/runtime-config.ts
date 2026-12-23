/**
 * GET /api/runtime-config — public runtime context for the web client.
 *
 * Self-hosted deployments: `{ mode: "selfhosted" }` (the client keeps its
 * original BYOD behaviour). Managed deployments: tenant, plan status,
 * features, limits and AI policy for the Host — never the database URL or
 * any token. Always `no-store`: status can change (trial → active →
 * suspended) and the client re-reads it on boot and while provisioning.
 */
import { createManagedRuntime, headerValue } from './_lib/managed/runtime.js';
import { publicRuntimeContext } from './_lib/managed/tenantResolver.js';

type VercelReq = {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
};
type VercelRes = {
  status: (code: number) => { json: (body: unknown) => unknown };
  setHeader: (k: string, v: string) => void;
};

const runtime = createManagedRuntime({ env: process.env });

export default async function handler(req: VercelReq, res: VercelRes): Promise<void> {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (!runtime.enabled) {
    res.status(200).json({ mode: 'selfhosted' });
    return;
  }
  if (runtime.misconfigured) {
    res.status(503).json({ mode: 'managed', error: 'platform_unavailable' });
    return;
  }

  const host = headerValue(req.headers, 'host');
  const ctx = await runtime.resolveHost(host);
  if (!ctx.ok) {
    res.status(ctx.status || 503).json({ mode: 'managed', error: ctx.code || 'platform_unavailable' });
    return;
  }
  res.status(200).json(publicRuntimeContext(ctx));
}

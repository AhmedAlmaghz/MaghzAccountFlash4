/**
 * GET /api/health — liveness/readiness probe for the platform.
 * Never touches the database or the platform: it only reports the mode and
 * whether managed mode is configured. Deep tenant checks belong to
 * /api/runtime-config (status) and /api/db (connectivity).
 */
import { readManagedConfig } from './_lib/managed/config.js';

type VercelReq = { method?: string };
type VercelRes = {
  status: (code: number) => { json: (body: unknown) => unknown };
  setHeader: (k: string, v: string) => void;
};

const config = readManagedConfig(process.env);

export default async function handler(req: VercelReq, res: VercelRes): Promise<void> {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.status(405).json({ ok: false, error: 'method_not_allowed' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  if (config.misconfigured) {
    res.status(503).json({ ok: false, mode: config.mode, error: 'managed_misconfigured', missing: config.missing });
    return;
  }
  res.status(200).json({ ok: true, mode: config.mode });
}

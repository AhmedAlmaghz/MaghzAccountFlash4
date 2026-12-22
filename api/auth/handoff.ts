/**
 * Vercel serverless function: POST /api/auth/handoff
 *
 * Managed hosting only — exchanges a short-lived platform-signed handoff
 * token for a relay session JWT (see api/_lib/managed/handoff.js). Self-
 * hosted deployments answer 404 and never expose this route.
 */
import { createHandoffHandler } from '../_lib/managed/handoff.js';

type VercelReq = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};
type VercelRes = {
  status: (code: number) => { json: (body: unknown) => unknown };
  setHeader: (k: string, v: string) => void;
};

const handoff = createHandoffHandler({ env: process.env });

export default async function handler(req: VercelReq, res: VercelRes): Promise<void> {
  try {
    res.setHeader('Cache-Control', 'no-store');
    await handoff.handle({ method: req.method, body: req.body, headers: req.headers }, res);
  } catch {
    res.status(500).json({ success: false, code: 'unavailable', error: 'handoff failure' });
  }
}

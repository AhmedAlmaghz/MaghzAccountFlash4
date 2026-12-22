/**
 * Vercel serverless function: /api/jobs (managed mode, Phase D)
 *
 * POST queues a background job on the platform (Vercel Sandbox/Workflow in a
 * real deployment); GET polls its status. Self-hosted deployments answer 404
 * and lower plans answer 403 sandbox-disabled.
 */
import { createManagedRuntime } from '../_lib/managed/runtime.js';
import { createJobsHandler } from '../_lib/managed/jobs.js';

type VercelReq = {
  method?: string;
  url?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};
type VercelRes = {
  status: (code: number) => { json: (body: unknown) => unknown };
  setHeader: (k: string, v: string) => void;
  end?: (body?: string) => void;
};

const runtime = createManagedRuntime({ env: process.env });
const jobs = createJobsHandler({ runtime, env: process.env });

export default async function handler(req: VercelReq, res: VercelRes): Promise<void> {
  try {
    await jobs.handle(req, res);
  } catch {
    res.status(500).json({ success: false, code: 'unavailable', error: 'jobs failure' });
  }
}

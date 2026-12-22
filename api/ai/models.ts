/**
 * GET /api/ai/models — models allowed by the tenant's plan (OpenAI list shape).
 */
import { createManagedRuntime } from '../../_lib/managed/runtime.js';
import { createAiProxy } from '../../_lib/managed/aiProxy.js';

type VercelReq = {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
};
type VercelRes = {
  status: (code: number) => { json?: (body: unknown) => unknown };
  setHeader: (k: string, v: string) => void;
  end?: () => void;
};

const runtime = createManagedRuntime({ env: process.env });
const proxy = createAiProxy({ runtime, env: process.env });

export default async function handler(req: VercelReq, res: VercelRes): Promise<void> {
  try {
    await proxy.handleModels(req, res);
  } catch {
    const out = res.status(500);
    if (out && typeof out.json === 'function') out.json({ error: { message: 'AI proxy failure', type: 'server_error', code: 'proxy_failure' } });
    else if (typeof res.end === 'function') res.end();
  }
}

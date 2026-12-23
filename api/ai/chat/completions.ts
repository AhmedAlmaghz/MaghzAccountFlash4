/**
 * POST /api/ai/chat/completions — OpenAI-compatible managed AI endpoint.
 * See api/_lib/managed/aiProxy.js for the full flow.
 */
import { createManagedRuntime } from '../../_lib/managed/runtime.js';
import { createAiProxy } from '../../_lib/managed/aiProxy.js';

type VercelReq = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};
type VercelRes = {
  status: (code: number) => { json?: (body: unknown) => unknown };
  setHeader: (k: string, v: string) => void;
  write?: (chunk: unknown) => void;
  end?: () => void;
};

const runtime = createManagedRuntime({ env: process.env });
const proxy = createAiProxy({ runtime, env: process.env });

export default async function handler(req: VercelReq, res: VercelRes): Promise<void> {
  try {
    await proxy.handleChat(req, res);
  } catch {
    const out = res.status(500);
    if (out && typeof out.json === 'function') out.json({ error: { message: 'AI proxy failure', type: 'server_error', code: 'proxy_failure' } });
    else if (typeof res.end === 'function') res.end();
  }
}

/**
 * Minimal typings for the plain-JS handoff handler
 * (api/_lib/managed/handoff.js) — same pattern as relayHandler.d.ts.
 */

export interface HandoffRequest {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
}

export interface HandoffResponse {
  status: (code: number) => { json: (body: unknown) => unknown };
  setHeader?: (k: string, v: string) => void;
}

export interface HandoffPool {
  query: (sql: string, params?: unknown[]) => Promise<{ rows?: unknown[]; rowCount?: number }>;
  end: () => Promise<void>;
}

export interface HandoffHandlerDeps {
  env?: Record<string, string | undefined>;
  runtime?: unknown;
  now?: () => number;
  poolFactory?: (config: Record<string, unknown>) => HandoffPool;
}

export interface HandoffHandler {
  handle: (req: HandoffRequest, res: HandoffResponse) => Promise<void>;
}

export function createHandoffHandler(deps?: HandoffHandlerDeps): HandoffHandler;

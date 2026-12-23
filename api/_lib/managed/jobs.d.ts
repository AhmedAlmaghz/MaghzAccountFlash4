/**
 * Minimal typings for the plain-JS jobs handler (api/_lib/managed/jobs.js).
 */

export interface JobsRequest {
  method?: string;
  url?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
}

export interface JobsResponse {
  status: (code: number) => { json: (body: unknown) => unknown };
  setHeader?: (k: string, v: string) => void;
  end?: (body?: string) => void;
}

export interface JobsHandlerDeps {
  runtime?: unknown;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

export interface JobsHandler {
  handle: (req: JobsRequest, res: JobsResponse) => Promise<void>;
  authenticate: (headers: Record<string, string | string[] | undefined>) => Promise<unknown>;
  JOB_KINDS: Record<string, string>;
}

export function createJobsHandler(deps?: JobsHandlerDeps): JobsHandler;

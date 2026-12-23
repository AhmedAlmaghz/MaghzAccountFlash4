/**
 * Control-plane (platform) HTTP client.
 *
 * The runtime never holds the platform's database credentials or the Vercel
 * token. It only holds PLATFORM_SERVICE_TOKEN, sent as a bearer token and
 * used to HMAC-sign every request:
 *
 *   signature = hex(HMAC-SHA256(serviceToken, METHOD + "\n" + path + "\n" + timestamp + "\n" + rawBody))
 *
 * `path` includes the query string, exactly as sent. The platform rejects a
 * timestamp older than 5 minutes, so a captured request cannot be replayed.
 * Timeouts are short (the relay is on the user's request path) and every
 * failure is returned as a typed envelope — callers decide fail-closed.
 */

import { createHmac } from 'node:crypto';
import { readManagedConfig } from './config.js';

const DEFAULT_TIMEOUT_MS = 3000;

export function signPlatformRequest({ serviceToken, method, path, timestamp, rawBody }) {
  return createHmac('sha256', String(serviceToken || ''))
    .update(`${String(method || 'GET').toUpperCase()}\n${path}\n${timestamp}\n${rawBody || ''}`)
    .digest('hex');
}

export function createPlatformClient({
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const config = readManagedConfig(env);

  async function request(method, path, body) {
    if (!config.platformUrl || !config.serviceToken) {
      return { ok: false, status: 0, error: 'platform-not-configured', data: null };
    }
    if (typeof fetchImpl !== 'function') {
      return { ok: false, status: 0, error: 'fetch-unavailable', data: null };
    }
    const upper = String(method || 'GET').toUpperCase();
    const rawBody = body === undefined ? '' : JSON.stringify(body);
    const timestamp = String(now());
    const signature = signPlatformRequest({
      serviceToken: config.serviceToken,
      method: upper,
      path,
      timestamp,
      rawBody,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${config.platformUrl}${path}`, {
        method: upper,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${config.serviceToken}`,
          'x-maghz-timestamp': timestamp,
          'x-maghz-signature': signature,
        },
        body: rawBody === '' ? undefined : rawBody,
        signal: controller.signal,
      });
      const text = await res.text().catch(() => '');
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch { data = null; }
      }
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
      return { ok: false, status: 0, error: aborted ? 'timeout' : 'network', data: null };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    config,
    request,
    getRuntimeContext: (host) => request('GET', `/internal/runtime/context?host=${encodeURIComponent(String(host || ''))}`),
    aiAuthorize: (payload) => request('POST', '/internal/ai/authorize', payload),
    aiCommit: (payload) => request('POST', '/internal/ai/commit', payload),
    reportUsage: (events) => request('POST', '/internal/usage', events),
    verifyHandoff: (token) => request('POST', '/internal/handoff/verify', { token }),
    createJob: (payload) => request('POST', '/internal/jobs', payload),
    getJob: ({ jobId, tenantId } = {}) =>
      request('GET', `/internal/jobs?jobId=${encodeURIComponent(String(jobId || ''))}&tenantId=${encodeURIComponent(String(tenantId || ''))}`),
  };
}

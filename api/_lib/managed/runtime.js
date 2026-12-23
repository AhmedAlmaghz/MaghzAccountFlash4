/**
 * Managed runtime facade — one object wired into every API entry point.
 *
 * Self-hosted deployments (the default) get `enabled: false`, and every
 * consumer keeps its original code path untouched. Managed deployments get
 * a resolver bound to the platform client; if any required env variable is
 * missing the runtime reports `misconfigured` and callers fail closed (503).
 */

import { readManagedConfig } from './config.js';
import { createPlatformClient } from './platformClient.js';
import { createTenantResolver } from './tenantResolver.js';

export function createManagedRuntime({ env = process.env, fetchImpl, now, timeoutMs } = {}) {
  const config = readManagedConfig(env);

  if (!config.enabled) {
    return {
      enabled: false,
      misconfigured: false,
      missing: [],
      config,
      platform: null,
      resolveHost: async () => ({ ok: false, status: 404, code: 'not-managed', error: 'managed mode is disabled' }),
      resetCache: () => {},
    };
  }

  if (config.misconfigured) {
    return {
      enabled: true,
      misconfigured: true,
      missing: config.missing,
      config,
      platform: null,
      resolveHost: async () => ({ ok: false, status: 503, code: 'platform-unavailable', error: 'managed mode is not configured' }),
      resetCache: () => {},
    };
  }

  const platform = createPlatformClient({ env, fetchImpl, now, timeoutMs });
  const resolver = createTenantResolver({ env, platform, now });
  return {
    enabled: true,
    misconfigured: false,
    missing: [],
    config,
    platform,
    resolveHost: (host) => resolver.resolve(host),
    resetCache: () => resolver.clear(),
  };
}

/** First value of a header that may arrive as string or string[]. */
export function headerValue(headers, name) {
  if (!headers) return '';
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  if (!key) return '';
  const value = headers[key];
  return Array.isArray(value) ? String(value[0] || '') : String(value || '');
}

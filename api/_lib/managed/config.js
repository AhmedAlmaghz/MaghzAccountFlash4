/**
 * Managed-mode configuration (server side).
 *
 * Managed hosting is strictly opt-in: only `APP_MODE=managed` turns it on.
 * Anything else (unset, empty, "selfhosted", typo) keeps the exact
 * self-hosted BYOD behaviour — that guarantee is what keeps existing
 * deployments unbroken (R1 in docs_dev/vercel-platform/APP-CHANGES.md).
 *
 * When enabled, every required variable is validated up front. A missing
 * value marks the runtime "misconfigured", and every managed endpoint fails
 * closed with 503 instead of silently falling back to client-supplied
 * database URLs.
 */

function trimSlash(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

export function readManagedConfig(env = process.env) {
  const e = env || {};
  const rawMode = String(e.APP_MODE || '').trim().toLowerCase();
  const enabled = rawMode === 'managed';

  const platformUrl = trimSlash(e.PLATFORM_URL);
  const serviceToken = String(e.PLATFORM_SERVICE_TOKEN || '');
  const baseDomain = String(e.MANAGED_BASE_DOMAIN || '')
    .trim()
    .toLowerCase()
    .replace(/^\*\./, '')
    .replace(/\.$/, '');

  const missing = [];
  if (enabled) {
    const isProd = e.VERCEL_ENV === 'production' || e.NODE_ENV === 'production';
    const httpsOk = /^https:\/\//i.test(platformUrl) || (!isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(platformUrl));
    if (!httpsOk) missing.push('PLATFORM_URL');
    if (serviceToken.length < 16) missing.push('PLATFORM_SERVICE_TOKEN');
    if (!baseDomain) missing.push('MANAGED_BASE_DOMAIN');
  }

  return {
    enabled,
    mode: enabled ? 'managed' : 'selfhosted',
    platformUrl,
    serviceToken,
    baseDomain,
    missing,
    misconfigured: enabled && missing.length > 0,
  };
}

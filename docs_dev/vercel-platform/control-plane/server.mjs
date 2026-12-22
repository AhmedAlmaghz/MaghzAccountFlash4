/**
 * Standalone runner for the reference control plane (local development).
 *
 *   PLATFORM_SERVICE_TOKEN=... PLATFORM_SIGNING_SECRET=... \
 *   MANAGED_BASE_DOMAIN=maghz.local PORT=4010 node server.mjs
 *
 * Optional: CONTROL_PLANE_TENANTS='[{"id":"ten_acme","slug":"acme", ...}]'
 * or CONTROL_PLANE_DEMO=1 to load a demo tenant with a local database URL
 * from DATABASE_URL.
 */

import http from 'node:http';
import { createControlPlane } from './controlPlane.mjs';

const port = Number(process.env.PORT || 4010);
const serviceToken = process.env.PLATFORM_SERVICE_TOKEN || 'dev-control-plane-service-token-0123456789';
const signingSecret = process.env.PLATFORM_SIGNING_SECRET || 'dev-control-plane-signing-secret-0123456789';
const baseDomain = process.env.MANAGED_BASE_DOMAIN || 'maghz.local';

function loadTenants() {
  if (process.env.CONTROL_PLANE_TENANTS) {
    try {
      const parsed = JSON.parse(process.env.CONTROL_PLANE_TENANTS);
      if (Array.isArray(parsed)) return parsed;
    } catch (err) {
      console.error('[control-plane] CONTROL_PLANE_TENANTS is not valid JSON:', err.message);
    }
  }
  if (process.env.CONTROL_PLANE_DEMO === '1') {
    return [{
      id: 'ten_demo',
      slug: 'demo',
      name: 'Demo Workspace',
      status: 'active',
      dbUrl: process.env.DATABASE_URL || '',
      features: { ai: true, jev: true, handoffSso: true, resetData: false },
      limits: { users: 10, companies: 2, maxTokensPerRequest: 4096 },
      ai: { models: ['openai/gpt-4o-mini'], defaultModel: 'openai/gpt-4o-mini' },
      wallet: { allowanceUsd: 10, usedUsd: 0, periodEnd: null },
      plan: { id: 'pro', name: 'Pro', renewsAt: null, trialEndsAt: null },
      branding: { appName: 'Maghz' },
      platform: { consoleUrl: 'https://console.example.test' },
    }];
  }
  return [];
}

const controlPlane = createControlPlane({
  tenants: loadTenants(),
  serviceToken,
  signingSecret,
  baseDomain,
});

const server = http.createServer((req, res) => {
  controlPlane.handle(req, res).catch((err) => {
    console.error('[control-plane] unhandled error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
    }
    res.end(JSON.stringify({ ok: false, error: 'internal_error' }));
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[control-plane] listening on http://127.0.0.1:${port} (base domain: ${baseDomain})`);
});
